package httpapi

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"github.com/leon82/pcp/cloud/internal/model"
	"github.com/leon82/pcp/cloud/internal/protocol"
)

type pushService struct {
	dir             string
	private, public string
	mu              sync.Mutex
	client          webpush.HTTPClient
}

// 单实例部署：只保存签名密钥和每代配对的订阅，消息内容不落盘。
func openPush(root string) (*pushService, error) {
	dir := filepath.Join(root, ".push")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	p := &pushService{dir: dir, client: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	path := filepath.Join(dir, "vapid.json")
	var keys [2]string
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		keys[0], keys[1], err = webpush.GenerateVAPIDKeys()
		if err != nil {
			return nil, err
		}
		b, _ = json.Marshal(keys)
		if err = os.WriteFile(path, b, 0600); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	if json.Unmarshal(b, &keys) != nil || keys[0] == "" || keys[1] == "" {
		return nil, errors.New("invalid push keys")
	}
	p.private, p.public = keys[0], keys[1]
	return p, nil
}

func validPush(sub webpush.Subscription) bool {
	u, err := url.Parse(sub.Endpoint)
	if err != nil || len(sub.Endpoint) > 4096 || u.Scheme != "https" || u.User != nil || u.Fragment != "" || u.Path == "" {
		return false
	}
	switch u.Host {
	case "web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com":
	default:
		if !strings.HasSuffix(u.Host, ".notify.windows.com") {
			return false
		}
	}
	auth, err := base64.RawURLEncoding.DecodeString(sub.Keys.Auth)
	if err != nil || len(auth) != 16 {
		return false
	}
	key, err := base64.RawURLEncoding.DecodeString(sub.Keys.P256dh)
	if err != nil {
		return false
	}
	_, err = ecdh.P256().NewPublicKey(key)
	return err == nil
}

func (p *pushService) path(pair model.ID) string { return filepath.Join(p.dir, pair.String()+".json") }
func (p *pushService) load(pair model.ID) (sub webpush.Subscription) {
	b, err := os.ReadFile(p.path(pair))
	if err == nil {
		_ = json.Unmarshal(b, &sub)
	}
	return
}

func (s *Server) handleConnection(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	dev, err := s.cfg.Store.DeviceByID(r.Context(), pair.DeviceID)
	if err != nil {
		s.fail(w, err)
		return
	}
	bridge, online := s.cfg.Hub.Bridge(dev.ID)
	reply := map[string]any{"device": dev.Name, "online": online, "lastSeenAt": dev.LastSeenAt, "now": s.cfg.Now()}
	if online {
		reply["capacity"] = bridge.Capacity()
	}
	if p := s.push; p != nil {
		p.mu.Lock()
		sub := p.load(pair.ID)
		p.mu.Unlock()
		reply["publicKey"] = p.public
		reply["subscribed"] = sub.Endpoint != ""
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, reply)
}

func (s *Server) handlePush(w http.ResponseWriter, r *http.Request) {
	pair, err := s.requirePairToken(r, r.URL.Query().Get("pairId"))
	if err != nil {
		s.fail(w, err)
		return
	}
	p := s.push
	if p == nil || pair.Status != model.PairActive {
		writeErr(w, 409, "unavailable", "当前配对无法设置通知")
		return
	}
	var body struct {
		Subscription *webpush.Subscription `json:"subscription"`
		Disable      bool                  `json:"disable"`
	}
	if err = decode(r, &body); err != nil {
		s.fail(w, err)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	path := p.path(pair.ID)
	if body.Disable {
		err = os.Remove(path)
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	} else {
		if body.Subscription == nil || !validPush(*body.Subscription) {
			writeErr(w, 400, "invalid_subscription", "浏览器推送订阅无效或服务不受支持")
			return
		}
		b, _ := json.Marshal(body.Subscription)
		err = os.WriteFile(path+".next", b, 0600)
		if err == nil {
			err = os.Rename(path+".next", path)
		}
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"subscribed": !body.Disable})
}

func (s *Server) notify(pair model.ID, env protocol.Envelope) {
	p := s.push
	if p == nil {
		return
	}
	var title string
	ttl := 300
	switch env.Type {
	case protocol.TypeUIRequest:
		var info struct {
			ExpiresAt int64 `json:"expiresAt"`
		}
		if env.Decode(&info) != nil {
			return
		}
		ttl = 90
		if info.ExpiresAt > 0 {
			ttl = min(ttl, int((info.ExpiresAt-s.cfg.Now())/1000))
			if ttl < 1 {
				return
			}
		}
		title = "有操作等待审批"
	case protocol.TypeTaskSettled:
		title = "任务已完成"
	case protocol.TypeTaskFailed:
		title = "任务执行失败"
	case protocol.TypeBridgeOffline:
		title = "电脑已离线"
		ttl = 60
	default:
		return
	}
	go func() {
		p.mu.Lock()
		sub := p.load(pair)
		p.mu.Unlock()
		if sub.Endpoint == "" || !validPush(sub) {
			return
		}
		active, err := s.cfg.Store.PairByID(context.Background(), pair)
		if err != nil || active.Status != model.PairActive {
			return
		}
		payload, _ := json.Marshal(map[string]string{"title": title, "taskId": env.TaskID, "pairId": protocol.RefPair(pair)})
		resp, err := webpush.SendNotification(payload, &sub, &webpush.Options{HTTPClient: p.client, Subscriber: "https://lab.leon82.com", VAPIDPrivateKey: p.private, VAPIDPublicKey: p.public, TTL: ttl, Urgency: webpush.UrgencyHigh})
		if err != nil {
			s.cfg.Log.Warn("Web Push 发送失败")
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode == 410 || resp.StatusCode == 404 {
			p.mu.Lock()
			defer p.mu.Unlock()
			if p.load(pair).Endpoint == sub.Endpoint {
				_ = os.Remove(p.path(pair))
			}
		} else if resp.StatusCode >= 400 {
			s.cfg.Log.Warn("Web Push 服务拒绝请求", "status", resp.StatusCode)
		}
	}()
}
