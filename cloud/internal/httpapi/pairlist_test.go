package httpapi_test

// GET /pair/list（docs/MULTI-DEVICE.md §6.1 / MD1 验收）：
// 一台手机配多台 PC 后，用任一该 user 的 refreshToken 查全部 pairs；
// 别人的 refreshToken 查不到；未 claim（user_id NULL）的 pair 无属主 → 401。

import (
	"net/http"
	"testing"
	"context"
	"time"

	"github.com/leon82/pcp/cloud/internal/auth"
	"github.com/leon82/pcp/cloud/internal/model"
)

type deviceFixture struct {
	id    model.ID
	token string
	name  string
}

type pairListView struct {
	Pairs []struct {
		PairID string `json:"pairId"`
		Status string `json:"status"`
		Device *struct {
			DeviceID string `json:"deviceId"`
			Name     string `json:"name"`
			Online   bool   `json:"online"`
		} `json:"device"`
	} `json:"pairs"`
}

// 一个完整的「request → claim → approve」，返回 pairId 与 refreshToken。
// claimant 模拟手机自生成并持久化的客户端标识（同一台手机配多台 PC 时相同）。
func (e *env) pairOne(t *testing.T, claimant string, dev *deviceFixture) (pairID, refreshToken string) {
	t.Helper()
	var pr pairRequestResp
	resp := e.do("POST", "/pair/request", "Device "+dev.token, map[string]any{}, &pr)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("request 状态码 %d", resp.StatusCode)
	}
	var claim claimResp
	resp = e.do("POST", "/pair/claim", "Bearer "+e.userTok,
		map[string]any{"code": pr.Code, "deviceName": "iPhone 15", "platform": "web", "claimantId": claimant}, &claim)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("claim 状态码 %d", resp.StatusCode)
	}
	var approve map[string]any
	resp = e.do("POST", "/pair/approve", "Device "+dev.token,
		map[string]any{"pairId": claim.PairID, "decision": "approve"}, &approve)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve 状态码 %d", resp.StatusCode)
	}
	return claim.PairID, claim.RefreshToken
}

func (e *env) device(t *testing.T, name string) *deviceFixture {
	t.Helper()
	now := time.Now().UnixMilli()
	dev := model.Device{ID: model.NewID(), Name: name, Fingerprint: "fp-" + name, CreatedAt: now}
	if err := e.store.CreateDevice(context.Background(), dev); err != nil {
		t.Fatal(err)
	}
	plain, hash := auth.NewToken()
	if err := e.store.CreateToken(context.Background(), model.Token{
		ID: model.NewID(), Kind: model.TokenDevice, SubjectID: dev.ID, Hash: hash, CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	return &deviceFixture{id: dev.ID, token: plain, name: name}
}

// 一台手机（同一 claimant）配两台 PC：/pair/list 应返回 2 个 pair，含设备名与在线位。
func TestPairListMultipleDevices(t *testing.T) {
	e := newEnv(t)
	devA := e.device(t, "MacBook-Pro")
	devB := e.device(t, "Studio-Mini")

	pairA, refreshA := e.pairOne(t, "phone-abc", devA)
	pairB, refreshB := e.pairOne(t, "phone-abc", devB)
	_ = refreshB

	var list pairListView
	// 用 A 的 refreshToken 应能看到 A + B（同一台手机 / 同一 claimant）
	resp := e.do("GET", "/pair/list", "Bearer "+refreshA, nil, &list)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("状态码 %d", resp.StatusCode)
	}
	if len(list.Pairs) != 2 {
		t.Fatalf("应有 2 个 pair，实际 %d", len(list.Pairs))
	}
	found := map[string]string{}
	for _, p := range list.Pairs {
		if p.Device == nil {
			t.Fatalf("pair %s 缺设备信息", p.PairID)
		}
		found[p.PairID] = p.Device.Name
	}
	if found[pairA] != "MacBook-Pro" || found[pairB] != "Studio-Mini" {
		t.Fatalf("设备名对不上: %v", found)
	}

	// 另一台手机（不同 claimant）只看到自己的那台
	pairC, refreshC := e.pairOne(t, "phone-xyz", e.device(t, "iMac-Pro"))
	var list2 pairListView
	e.do("GET", "/pair/list", "Bearer "+refreshC, nil, &list2)
	if len(list2.Pairs) != 1 || list2.Pairs[0].PairID != pairC {
		t.Fatalf("不同 claimant 应只见自己的 pair，实际 %d 个", len(list2.Pairs))
	}

	// 没有 refreshToken → 401
	resp = e.do("GET", "/pair/list", "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("无凭据应 401，实际 %d", resp.StatusCode)
	}
}

// 未 claim 的 pair（user_id NULL）无属主：用它关联的 refresh token 查不到任何 pair。
// 用 pairToken（非 refresh）访问也应 401——只有 refreshToken 是查询凭据。
func TestPairListRejectsNonRefreshToken(t *testing.T) {
	e := newEnv(t)
	dev := e.device(t, "MacBook-Pro")
	pairID, refresh := e.pairOne(t, "phone-abc", dev)

	var sess struct {
		PairToken string `json:"pairToken"`
	}
	resp := e.do("POST", "/api/session", "Bearer "+refresh,
		map[string]any{"pairId": pairID}, &sess)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("换 pairToken 失败 %d", resp.StatusCode)
	}
	resp = e.do("GET", "/pair/list", "Bearer "+sess.PairToken, nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("pairToken 不应能查 pair/list，实际 %d", resp.StatusCode)
	}
}

// 老客户端未持久化 claimant（claim 不带 claimantId）：pair.ClaimantID 为空 → 401。
// 避免「空 claimant 共享一个桶」把不同手机的 pair 串在一起。
func TestPairListRequiresClaimant(t *testing.T) {
	e := newEnv(t)
	dev := e.device(t, "MacBook-Pro")
	var pr pairRequestResp
	e.do("POST", "/pair/request", "Device "+dev.token, map[string]any{}, &pr)
	var claim claimResp
	e.do("POST", "/pair/claim", "Bearer "+e.userTok,
		map[string]any{"code": pr.Code, "deviceName": "iPhone 15", "platform": "web"}, &claim) // 不带 claimantId
	e.do("POST", "/pair/approve", "Device "+dev.token,
		map[string]any{"pairId": claim.PairID, "decision": "approve"}, nil)

	resp := e.do("GET", "/pair/list", "Bearer "+claim.RefreshToken, nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("无 claimant 应 401，实际 %d", resp.StatusCode)
	}
}
