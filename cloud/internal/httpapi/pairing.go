package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/leon82/pcp/cloud/internal/auth"
	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/pairing"
	"github.com/leon82/pcp/cloud/internal/protocol"
)

type claimBody struct {
	Code       string `json:"code"`
	DeviceName string `json:"deviceName"`
	Platform   string `json:"platform"`
	// ClaimantID 由手机生成并持久化，用于 claim 幂等与抢码判定。
	// 手机不再需要登录，所以这是唯一能区分"同一台手机重试"的标识。
	ClaimantID string `json:"claimantId"`
	// Fingerprint 浏览器环境指纹（每次打开页面可重算，不依赖本地存储）。
	// 同机重配对时云端据此免人工批准（见 autoApproveForRepeatClient）。
	Fingerprint string `json:"fingerprint"`
}

type approveBody struct {
	PairID   string `json:"pairId"`
	Decision string `json:"decision"` // approve | reject
	Takeover bool   `json:"takeover"`
}

type revokeBody struct {
	PairID string `json:"pairId"`
	Reason string `json:"reason"`
}

type sessionBody struct {
	PairID string `json:"pairId"`
}

// handlePairRequest：PC 生成配对码。云只登记，不授权。
func (s *Server) handlePairRequest(w http.ResponseWriter, r *http.Request) {
	dev, err := s.requireDevice(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	res, err := s.cfg.Pairing.Request(r.Context(), dev.ID, model.ID{})
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"code":      res.Code,
		"expiresAt": res.ExpiresAt,
		// 扫码用的完整 URL，手机端可直接生成二维码
		"claimUrl": "/m?code=" + res.Code,
	})
}

// handlePairClaim：手机认领配对码。码只把手机带进「待批列表」，不产生权限。
func (s *Server) handlePairClaim(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !s.limiter.allow("claim:"+ip, s.cfg.Now()) {
		writeErr(w, http.StatusTooManyRequests, "rate_limited", "尝试过于频繁，请稍后再试")
		return
	}

	var body claimBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	normalized := pairing.NormalizeCode(body.Code)
	// 每码最多 5 次失败尝试，防撞库
	if !s.limiter.allow("code:"+normalized, s.cfg.Now()) {
		_ = s.cfg.Store.PairCodeDelete(r.Context(), normalized)
		writeErr(w, http.StatusTooManyRequests, "rate_limited", "该配对码尝试次数过多，已作废")
		return
	}

	res, err := s.cfg.Pairing.Claim(r.Context(), pairing.ClaimInput{
		Code:        body.Code,
		ClaimantID:  body.ClaimantID,
		IP:          ip,
		DeviceName:  body.DeviceName,
		Fingerprint: body.Fingerprint,
	})
	if err != nil {
		s.fail(w, err)
		return
	}

	// 同一台手机（环境指纹与历史 pair 一致）重新配对：免回 PC 点批准。
	// 触发条件保守：指纹完整匹配 + 最近 30 天内该 Mac 确实与这类环境配对过。
	// 任何一步失败都不影响正常流程（继续等 PC 手动批准）。
	if res.Status == "pending_approval" && body.Fingerprint != "" {
		if err := s.autoApproveForRepeatClient(r.Context(), res.PairID, body.Fingerprint); err != nil {
			s.cfg.Log.Info("同机自动批准未触发", "pair", res.PairID, "reason", err)
		} else {
			res.Status = "active"
			s.cfg.Log.Info("同机重配对：自动批准", "pair", res.PairID)
		}
	}

	// 立刻通知 PC：有人申请接管（同机自动批准后不再推 —— 已经批完了）
	if pairNow, err := s.cfg.Store.PairByID(r.Context(), mustRef(res.PairID)); err == nil && pairNow.Status == model.PairPendingApproval {
		env, _ := protocol.New(protocol.TypeUIRequest, s.cfg.Now()).WithPayload(map[string]any{
			"kind":       "pair_approval",
			"pairId":     res.PairID,
			"deviceName": body.DeviceName,
			"platform":   body.Platform,
			"claimIp":    ip,
		})
		env.PairID = res.PairID
		_ = s.cfg.Hub.Send(pairNow.DeviceID, env)
	}

	writeJSON(w, http.StatusOK, res)
}

// handlePairApprove：**唯一的授权动作**，只能由 device 凭据发起。
func (s *Server) handlePairApprove(w http.ResponseWriter, r *http.Request) {
	dev, err := s.requireDevice(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	var body approveBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	pairID, err := protocol.ParseRef(body.PairID, "p")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "pairId 格式非法")
		return
	}

	if body.Decision == "reject" {
		if err := s.cfg.Pairing.Reject(r.Context(), dev.ID, pairID); err != nil {
			s.fail(w, err)
			return
		}
		s.publishPairEvent(pairID, protocol.TypePairRejected, nil)
		writeJSON(w, http.StatusOK, map[string]string{"pairId": body.PairID, "status": "rejected"})
		return
	}

	res, err := s.cfg.Pairing.Approve(r.Context(), dev.ID, pairID, body.Takeover)
	if err != nil {
		s.fail(w, err)
		return
	}
	// 让已连着的手机立刻知道通过了（手机也可能在轮询 /pair/current）
	s.publishPairEvent(pairID, protocol.TypePairApproved, map[string]any{
		"pairId":   res.PairID,
		"takeover": res.Takeover,
	})
	writeJSON(w, http.StatusOK, res)
}

// handlePairReject 保留为显式端点，与 approve 的 decision=reject 等价。
func (s *Server) handlePairReject(w http.ResponseWriter, r *http.Request) {
	dev, err := s.requireDevice(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	var body revokeBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	pairID, err := protocol.ParseRef(body.PairID, "p")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "pairId 格式非法")
		return
	}
	if err := s.cfg.Pairing.Reject(r.Context(), dev.ID, pairID); err != nil {
		s.fail(w, err)
		return
	}
	s.publishPairEvent(pairID, protocol.TypePairRejected, nil)
	writeJSON(w, http.StatusOK, map[string]string{"status": "rejected"})
}

// handlePairRevoke：任一方都能单方面断开（fail-safe）。
func (s *Server) handlePairRevoke(w http.ResponseWriter, r *http.Request) {
	var body revokeBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	pairID, err := protocol.ParseRef(body.PairID, "p")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "pairId 格式非法")
		return
	}

	// 先试 device 凭据，再试手机 user 凭据
	if dev, derr := s.requireDevice(r); derr == nil {
		if err := s.cfg.Pairing.Revoke(r.Context(), pairID, "device", dev.ID); err != nil {
			s.fail(w, err)
			return
		}
	} else if plain, ok := authBearer(r); ok {
		// 手机：既接受 refreshToken（L1 常态），也接受 user 凭据（将来有登录时）
		tok, terr := s.cfg.Store.TokenByHash(r.Context(), auth.Hash(plain))
		if terr != nil || tok.Revoked() || tok.Expired(s.cfg.Now()) {
			s.fail(w, errUnauthorized)
			return
		}
		switch tok.Kind {
		case model.TokenRefresh:
			if tok.SubjectID != pairID {
				s.fail(w, errUnauthorized)
				return
			}
			if err := s.cfg.Pairing.Revoke(r.Context(), pairID, "mobile", model.ID{}); err != nil {
				s.fail(w, err)
				return
			}
		case model.TokenUser:
			if err := s.cfg.Pairing.Revoke(r.Context(), pairID, "mobile", tok.SubjectID); err != nil {
				s.fail(w, err)
				return
			}
		default:
			s.fail(w, errUnauthorized)
			return
		}
	} else {
		s.fail(w, errUnauthorized)
		return
	}

	s.publishPairEvent(pairID, protocol.TypePairRevoked, map[string]any{"reason": body.Reason})
	writeJSON(w, http.StatusOK, map[string]string{"status": "revoked"})
}

// handlePairCurrent 给两端做状态查询：手机轮询此处等待 approve。
func (s *Server) handlePairCurrent(w http.ResponseWriter, r *http.Request) {
	if dev, err := s.requireDevice(r); err == nil {
		pairs, _ := s.cfg.Store.PairsByDevice(r.Context(), dev.ID)
		writeJSON(w, http.StatusOK, map[string]any{
			"device": map[string]any{
				"deviceId": dev.ID.String(),
				"name":     dev.Name,
				"online":   s.cfg.Hub.Online(dev.ID),
			},
			"pairs": s.pairViews(r, pairs),
		})
		return
	}

	// 手机端：用 refreshToken 查自己这个 pair 的状态（L1 没有用户登录）
	if plain, ok := authBearer(r); ok {
		tok, err := s.cfg.Store.TokenByHash(r.Context(), auth.Hash(plain))
		if err == nil && !tok.Revoked() && !tok.Expired(s.cfg.Now()) {
			if tok.Kind == model.TokenRefresh {
				pair, err := s.cfg.Store.PairByID(r.Context(), tok.SubjectID)
				if err == nil {
					writeJSON(w, http.StatusOK, map[string]any{"pairs": s.pairViews(r, []model.Pair{pair})})
					return
				}
			}
			if tok.Kind == model.TokenUser {
				pairs, _ := s.cfg.Store.PairsByUser(r.Context(), tok.SubjectID)
				writeJSON(w, http.StatusOK, map[string]any{"pairs": s.pairViews(r, pairs)})
				return
			}
		}
	}
	s.fail(w, errUnauthorized)
}

// handlePairList：手机多设备列表（docs/MULTI-DEVICE.md §6.1）。
// 任一该「手机」的 refreshToken 都能查。注意分组键是 claimant_id（手机自生成
// 并持久化的客户端实例标识）而不是 pair.user_id —— L1 里 user 是「设备主人」
// （每台 PC 各一个），同一台手机配的多台 PC 分属不同 user。claimant 为空
// （老客户端/未持久化）时查不到任何 pair → 401。
func (s *Server) handlePairList(w http.ResponseWriter, r *http.Request) {
	plain, ok := authBearer(r)
	if !ok {
		s.fail(w, errUnauthorized)
		return
	}
	tok, err := s.cfg.Store.TokenByHash(r.Context(), auth.Hash(plain))
	if err != nil || tok.Revoked() || tok.Expired(s.cfg.Now()) || tok.Kind != model.TokenRefresh {
		s.fail(w, errUnauthorized)
		return
	}
	pair, err := s.cfg.Store.PairByID(r.Context(), tok.SubjectID)
	if err != nil || pair.ClaimantID == "" {
		s.fail(w, errUnauthorized)
		return
	}
	pairs, err := s.cfg.Store.PairsByClaimant(r.Context(), pair.ClaimantID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pairs": s.pairViews(r, pairs)})
}

// handleSession：refreshToken 换 12h pairToken（幂等，可反复换）。
func (s *Server) handleSession(w http.ResponseWriter, r *http.Request) {
	plain, ok := authBearer(r)
	if !ok {
		s.fail(w, errUnauthorized)
		return
	}
	var body sessionBody
	if err := decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	pairID, err := protocol.ParseRef(body.PairID, "p")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "pairId 格式非法")
		return
	}
	token, expires, err := s.cfg.Pairing.Session(r.Context(), plain, pairID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"pairToken": token,
		"expiresAt": expires,
	})
}

func authBearer(r *http.Request) (string, bool) {
	return auth.BearerToken(r.Header.Get("Authorization"))
}

func (s *Server) publishPairEvent(pairID model.ID, frameType string, payload any) {
	env, err := protocol.New(frameType, s.cfg.Now()).WithPayload(payload)
	if err != nil {
		return
	}
	s.cfg.Hub.Publish(pairID, env, protocol.Marshal)
}

func (s *Server) pairViews(r *http.Request, pairs []model.Pair) []map[string]any {
	out := make([]map[string]any, 0, len(pairs))
	for _, p := range pairs {
		view := map[string]any{
			"pairId":    protocol.RefPair(p.ID),
			"status":    string(p.Status),
			"createdAt": p.CreatedAt,
		}
		if p.ApprovedAt != nil {
			view["approvedAt"] = *p.ApprovedAt
		}
		if p.RevokedAt != nil {
			view["revokedAt"] = *p.RevokedAt
		}
		if p.RevokedBy != "" {
			view["revokedBy"] = p.RevokedBy
		}
		if p.ClaimIP != "" {
			view["claimIp"] = p.ClaimIP
		}
		if dev, err := s.cfg.Store.DeviceByID(r.Context(), p.DeviceID); err == nil {
			view["device"] = map[string]any{
				"deviceId":     dev.ID.String(),
				"name":         dev.Name,
				"online":       s.cfg.Hub.Online(dev.ID),
				"approvalMode": string(dev.ApprovalMode),
			}
		}
		if user, err := s.cfg.Store.UserByID(r.Context(), p.UserID); err == nil {
			view["user"] = map[string]any{
				"userId":      user.ID.String(),
				"displayName": user.DisplayName,
			}
		}
		out = append(out, view)
	}
	return out
}

// autoApproveForRepeatClient 在 claim 成功后检查：这个环境指纹是否与
// 该 Mac 最近 30 天内 pair 过的环境一致。是 → 系统自动批准（takeover）。
//
// 安全性依赖两个独立事实：
//  1. 配对码（120s、一次性、6 位）是门 —— 没有它连 claim 都进不来
//  2. 指纹匹配只是"认出旧手机"，不是授权本身
//
// 二者同时满足才免人工批准。指纹是环境特征（UA/语言/时区/屏幕），同型号
// 同系统的 iPhone 可能撞 —— 但撞了也拿不到配对码，无实际危害。
func (s *Server) autoApproveForRepeatClient(ctx context.Context, pairRef, fingerprint string) error {
	pairID, err := mustRefErr(pairRef)
	if err != nil {
		return err
	}
	pair, err := s.cfg.Store.PairByID(ctx, pairID)
	if err != nil {
		return err
	}
	device, err := s.cfg.Store.DeviceByID(ctx, pair.DeviceID)
	if err != nil {
		return err
	}
	_ = device

	// 最近 30 天（毫秒）内该 device 名下、状态为 active/revoked（曾生效过）的 pair
	const windowMs = int64(30 * 24 * 60 * 60 * 1000)
	since := s.cfg.Now() - windowMs
	pairs, err := s.cfg.Store.PairsByDevice(ctx, device.ID)
	if err != nil {
		return err
	}
	// 诊断用：列出窗口内候选指纹（截断），便于判断是"没记录"还是"不一致"
	var candidates []string
	for _, p := range pairs {
		if p.ID == pairID || p.CreatedAt < since || p.ClaimFingerprint == "" {
			continue
		}
		candidates = append(candidates, p.ClaimFingerprint[:8])
	}
	if len(candidates) > 0 {
		fpPrefix := fingerprint
		if len(fpPrefix) > 8 {
			fpPrefix = fpPrefix[:8]
		}
		s.cfg.Log.Info("指纹比对", "claim", fpPrefix, "candidates", candidates)
	}

	for _, p := range pairs {
		if p.ID == pairID {
			continue
		}
		if p.CreatedAt < since {
			continue
		}
		if p.ClaimFingerprint == "" || p.ClaimFingerprint != fingerprint {
			continue
		}
		// 命中：同机重配对
		if _, err := s.cfg.Pairing.ApproveBySystem(ctx, device.ID, pairID); err != nil {
			return err
		}
		return nil
	}
	return errNotRepeatClient
}

// errNotRepeatClient：不是"老手机"，继续走人工批准。
var errNotRepeatClient = errors.New("no matching fingerprint in window")

func mustRefErr(ref string) (model.ID, error) {
	id, err := protocol.ParseRef(ref, "p")
	if err != nil {
		return model.ID{}, err
	}
	return id, nil
}

func mustRef(ref string) model.ID {
	id, err := protocol.ParseRef(ref, "p")
	if err != nil {
		return model.ID{}
	}
	return id
}
