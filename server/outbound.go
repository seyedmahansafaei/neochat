package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The international outbound (2.9): when the country's link to the internet is cut or filtered,
// the few things the server itself fetches from abroad — push services, Let's Encrypt, the ad
// network and map tiles — can leave through a proxy instead:
//
//	direct  as before
//	proxy   any SOCKS5 / HTTP proxy, e.g. socks5://127.0.0.1:10808 from a separate Xray or Clash
//	v2ray   a share link (vless://, vmess://, trojan://, ss://) or an Xray outbound JSON; NeoChat
//	        writes the Xray config, runs Xray-core as a child process with a local SOCKS inbound and
//	        restarts it when it stops.
//
// Link previews and bot webhooks stay direct: their guard against reaching the server's own network
// checks the address they connect to, which behind a proxy would always be the proxy.

type outboundSettings struct {
	Mode  string `json:"mode"`  // direct | proxy | v2ray
	Proxy string `json:"proxy"` // proxy mode
	Link  string `json:"link"`  // v2ray mode: share link or JSON
}

type outboundState struct {
	mu    sync.RWMutex
	cfg   outboundSettings
	proxy *url.URL
	xray  *xrayRunner
}

func (s *Server) outboundProxy(*http.Request) (*url.URL, error) {
	if s == nil || s.outbound == nil {
		return nil, nil
	}
	s.outbound.mu.RLock()
	defer s.outbound.mu.RUnlock()
	return s.outbound.proxy, nil
}

// outboundClient is an HTTP client for requests to the internet; it follows the outbound setting
// at request time, so clients made at startup pick up later changes.
func (s *Server) outboundClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:                 s.outboundProxy,
			DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 20 * time.Second,
			MaxIdleConns:          32,
			IdleConnTimeout:       90 * time.Second,
			ForceAttemptHTTP2:     true,
		},
	}
}

func parseProxyURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if !strings.Contains(raw, "://") {
		raw = "socks5://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Port() == "" {
		return nil, errf(400, "bad_request", "enter the proxy as socks5://host:port or http://host:port")
	}
	switch u.Scheme {
	case "socks5", "socks5h", "socks":
		u.Scheme = "socks5" // Go's SOCKS5 client always lets the proxy resolve names
	case "http", "https":
	default:
		return nil, errf(400, "bad_request", "the proxy must be socks5://, http:// or https://")
	}
	return u, nil
}

func (s *Server) loadOutbound() {
	s.outbound = &outboundState{}
	var raw string
	cfg := outboundSettings{Mode: "direct"}
	if err := s.db.QueryRow(`SELECT value FROM settings WHERE key='outbound'`).Scan(&raw); err == nil {
		json.Unmarshal([]byte(raw), &cfg)
	} else if !errors.Is(err, sql.ErrNoRows) {
		log.Printf("outbound: %v", err)
	}
	if err := s.applyOutbound(cfg); err != nil {
		log.Printf("outbound: %v — using a direct connection", err)
		s.applyOutbound(outboundSettings{Mode: "direct"})
	}
}

func (s *Server) applyOutbound(cfg outboundSettings) error {
	o := s.outbound
	var proxy *url.URL
	var outJSON []byte
	switch cfg.Mode {
	case "proxy":
		p, err := parseProxyURL(cfg.Proxy)
		if err != nil {
			return err
		}
		proxy = p
	case "v2ray":
		ob, err := xrayOutbound(cfg.Link)
		if err != nil {
			return err
		}
		outJSON = ob
	default:
		cfg = outboundSettings{Mode: "direct", Proxy: cfg.Proxy, Link: cfg.Link}
	}
	o.mu.Lock()
	old := o.xray
	o.xray = nil
	o.mu.Unlock()
	if old != nil {
		old.stop()
	}
	if outJSON != nil {
		x, err := startXray(filepath.Join(s.opts.DataDir, "xray"), outJSON)
		if err != nil {
			return err
		}
		proxy = &url.URL{Scheme: "socks5", Host: "127.0.0.1:" + strconv.Itoa(x.port)}
		o.mu.Lock()
		o.xray = x
		o.mu.Unlock()
	}
	o.mu.Lock()
	o.cfg, o.proxy = cfg, proxy
	o.mu.Unlock()
	if cfg.Mode != "direct" {
		log.Printf("outbound: international traffic leaves through %s (%s)", cfg.Mode, proxy.Host)
	}
	return nil
}

func (s *Server) stopOutbound() {
	if s.outbound == nil {
		return
	}
	s.outbound.mu.Lock()
	x := s.outbound.xray
	s.outbound.xray = nil
	s.outbound.mu.Unlock()
	if x != nil {
		x.stop()
	}
}

func (s *Server) outboundStatus() map[string]any {
	o := s.outbound
	o.mu.RLock()
	cfg, proxy, x := o.cfg, o.proxy, o.xray
	o.mu.RUnlock()
	out := map[string]any{"mode": cfg.Mode, "proxy": cfg.Proxy, "link": cfg.Link}
	if proxy != nil {
		out["via"] = proxy.Scheme + "://" + proxy.Host
	}
	if sum := linkSummary(cfg.Link); sum != nil {
		out["summary"] = sum
	}
	bin, _ := findXray()
	xs := map[string]any{"installed": bin != "", "path": bin}
	if bin != "" {
		xs["version"] = xrayVersion(bin)
	}
	if x != nil {
		for k, v := range x.status() {
			xs[k] = v
		}
	}
	out["xray"] = xs
	return out
}

func (s *Server) handleAdminOutbound(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var req outboundSettings
		if err := readJSON(r, &req); err != nil {
			return err
		}
		req.Proxy, req.Link = strings.TrimSpace(req.Proxy), strings.TrimSpace(req.Link)
		if len(req.Link) > 64<<10 {
			return errf(400, "bad_request", "the config is too long")
		}
		if req.Mode == "v2ray" {
			if bin, _ := findXray(); bin == "" {
				return errf(400, "xray_missing", "Xray-core is not installed on this server; run: sudo neochat xray")
			}
		}
		if err := s.applyOutbound(req); err != nil {
			s.applyOutbound(outboundSettings{Mode: "direct", Proxy: req.Proxy, Link: req.Link})
			return err
		}
		raw, _ := json.Marshal(req)
		if _, err := s.db.Exec(`INSERT INTO settings(key,value) VALUES('outbound',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(raw)); err != nil {
			return err
		}
		s.audit(u.ID, "outbound", req.Mode, nil)
	}
	writeJSON(w, 200, s.outboundStatus())
	return nil
}

// handleAdminOutboundTest fetches a tiny page from abroad through the outbound and times it.
func (s *Server) handleAdminOutboundTest(w http.ResponseWriter, r *http.Request, u *User) error {
	c := s.outboundClient(15 * time.Second)
	start := time.Now()
	out := map[string]any{}
	for _, target := range []string{"https://www.gstatic.com/generate_204", "https://cp.cloudflare.com/"} {
		req, _ := http.NewRequestWithContext(r.Context(), "GET", target, nil)
		res, err := c.Do(req)
		if err != nil {
			out["error"] = err.Error()
			continue
		}
		io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		res.Body.Close()
		out = map[string]any{"ok": res.StatusCode < 500, "status": res.StatusCode, "ms": time.Since(start).Milliseconds(), "target": target}
		break
	}
	writeJSON(w, 200, out)
	return nil
}

// ---------------------------------------------------------------------------- Xray-core process

// findXray looks for the Xray-core binary next to NeoChat, in the installer's folder and on PATH.
func findXray() (string, error) {
	name := "xray"
	if runtime.GOOS == "windows" {
		name = "xray.exe"
	}
	var dirs []string
	if exe, err := os.Executable(); err == nil {
		dirs = append(dirs, filepath.Dir(exe))
	}
	dirs = append(dirs, "/usr/local/lib/neochat", "/usr/local/bin", "/usr/bin")
	for _, d := range dirs {
		p := filepath.Join(d, name)
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return p, nil
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	return "", errors.New("xray not found")
}

var xrayVersions sync.Map // path -> version line

func xrayVersion(bin string) string {
	if v, ok := xrayVersions.Load(bin); ok {
		return v.(string)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	b, err := exec.CommandContext(ctx, bin, "version").Output()
	v := ""
	if err == nil {
		v = strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0])
	}
	xrayVersions.Store(bin, v)
	return v
}

type xrayRunner struct {
	dir    string
	port   int
	mu     sync.Mutex
	cmd    *exec.Cmd
	quit   chan struct{}
	done   chan struct{}
	logs   []string
	err    string
	starts int
	since  time.Time
}

func freeLocalPort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func startXray(dir string, outbound []byte) (*xrayRunner, error) {
	bin, err := findXray()
	if err != nil {
		return nil, errf(400, "xray_missing", "Xray-core is not installed on this server; run: sudo neochat xray")
	}
	port, err := freeLocalPort()
	if err != nil {
		return nil, err
	}
	cfg := map[string]any{
		"log": map[string]any{"loglevel": "warning"},
		"inbounds": []any{map[string]any{
			"tag": "neochat-in", "listen": "127.0.0.1", "port": port, "protocol": "socks",
			"settings": map[string]any{"auth": "noauth", "udp": false},
		}},
		"outbounds": []any{json.RawMessage(outbound), map[string]any{"tag": "direct", "protocol": "freedom"}},
	}
	raw, _ := json.MarshalIndent(cfg, "", "  ")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return nil, err
	}
	// Let Xray reject a bad config before NeoChat switches over to it.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if b, err := exec.CommandContext(ctx, bin, "run", "-test", "-c", path).CombinedOutput(); err != nil {
		msg := strings.TrimSpace(string(b))
		if i := strings.LastIndex(msg, "\n"); i >= 0 {
			msg = msg[i+1:]
		}
		return nil, errf(400, "xray_config", "Xray rejected the config: "+msg)
	}
	x := &xrayRunner{dir: dir, port: port, quit: make(chan struct{}), done: make(chan struct{})}
	go x.loop(bin, path)
	return x, nil
}

func (x *xrayRunner) addLog(line string) {
	x.mu.Lock()
	x.logs = append(x.logs, line)
	if len(x.logs) > 40 {
		x.logs = x.logs[len(x.logs)-40:]
	}
	x.mu.Unlock()
}

func (x *xrayRunner) loop(bin, path string) {
	defer close(x.done)
	backoff := time.Second
	for {
		cmd := exec.Command(bin, "run", "-c", path)
		xraySysProc(cmd)
		pr, pw := io.Pipe()
		cmd.Stdout, cmd.Stderr = pw, pw
		go func() {
			sc := bufio.NewScanner(pr)
			for sc.Scan() {
				x.addLog(sc.Text())
			}
		}()
		x.mu.Lock()
		x.err = ""
		x.starts++
		x.since = time.Now()
		x.cmd = cmd
		x.mu.Unlock()
		err := cmd.Start()
		exited := make(chan error, 1)
		if err == nil {
			go func() { exited <- cmd.Wait() }()
		} else {
			exited <- err
		}
		select {
		case <-x.quit:
			if cmd.Process != nil {
				cmd.Process.Kill()
			}
			<-exited
			pw.Close()
			return
		case err := <-exited:
			pw.Close()
			msg := "xray stopped"
			if err != nil {
				msg = "xray stopped: " + err.Error()
			}
			x.mu.Lock()
			x.err, x.cmd = msg, nil
			ran := time.Since(x.since)
			x.mu.Unlock()
			log.Printf("outbound: %s; starting it again", msg)
			if ran > time.Minute {
				backoff = time.Second
			}
			select {
			case <-x.quit:
				return
			case <-time.After(backoff):
			}
			if backoff < 30*time.Second {
				backoff *= 2
			}
		}
	}
}

func (x *xrayRunner) stop() {
	select {
	case <-x.quit:
	default:
		close(x.quit)
	}
	<-x.done
}

func (x *xrayRunner) status() map[string]any {
	x.mu.Lock()
	defer x.mu.Unlock()
	out := map[string]any{"running": x.cmd != nil && x.err == "", "port": x.port, "error": x.err, "restarts": max(0, x.starts-1), "logs": append([]string{}, x.logs...)}
	if x.cmd != nil && x.cmd.Process != nil {
		out["pid"] = x.cmd.Process.Pid
		out["since"] = x.since.UnixMilli()
	}
	return out
}

// ---------------------------------------------------------------------------- share links

// xrayOutbound turns a share link or a pasted JSON config into one Xray outbound tagged "proxy".
func xrayOutbound(link string) ([]byte, error) {
	link = strings.TrimSpace(link)
	if link == "" {
		return nil, errf(400, "bad_request", "paste a vless://, vmess://, trojan:// or ss:// link, or an Xray JSON config")
	}
	if strings.HasPrefix(link, "{") {
		var top map[string]json.RawMessage
		if err := json.Unmarshal([]byte(link), &top); err != nil {
			return nil, errf(400, "bad_request", "the JSON could not be read: "+err.Error())
		}
		var ob map[string]any
		if raw, ok := top["outbounds"]; ok {
			// A full client config: take its first proxy outbound.
			var list []map[string]any
			json.Unmarshal(raw, &list)
			for _, o := range list {
				if p, _ := o["protocol"].(string); p != "" && p != "freedom" && p != "blackhole" && p != "dns" {
					ob = o
					break
				}
			}
		} else if _, ok := top["protocol"]; ok {
			json.Unmarshal([]byte(link), &ob)
		}
		if ob == nil {
			return nil, errf(400, "bad_request", "no proxy outbound found in the JSON")
		}
		ob["tag"] = "proxy"
		return json.Marshal(ob)
	}
	scheme, _, _ := strings.Cut(link, "://")
	var ob map[string]any
	var err error
	switch strings.ToLower(scheme) {
	case "vless", "trojan":
		ob, err = parseURLLink(strings.ToLower(scheme), link)
	case "vmess":
		ob, err = parseVmess(link)
	case "ss":
		ob, err = parseSS(link)
	default:
		return nil, errf(400, "bad_request", "unsupported link; use vless://, vmess://, trojan://, ss:// or JSON")
	}
	if err != nil {
		return nil, err
	}
	ob["tag"] = "proxy"
	return json.Marshal(ob)
}

func hostPort(host, port string) (string, int, error) {
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p > 65535 || host == "" {
		return "", 0, errf(400, "bad_request", "the link has no valid server address and port")
	}
	return strings.Trim(host, "[]"), p, nil
}

func parseURLLink(proto, link string) (map[string]any, error) {
	u, err := url.Parse(link)
	if err != nil {
		return nil, errf(400, "bad_request", "the link could not be read")
	}
	host, port, err := hostPort(u.Hostname(), u.Port())
	if err != nil {
		return nil, err
	}
	q := u.Query()
	secret := u.User.Username()
	if secret == "" {
		return nil, errf(400, "bad_request", "the link has no user id / password")
	}
	ob := map[string]any{"protocol": proto}
	if proto == "vless" {
		user := map[string]any{"id": secret, "encryption": firstNonEmpty(q.Get("encryption"), "none")}
		if f := q.Get("flow"); f != "" {
			user["flow"] = f
		}
		ob["settings"] = map[string]any{"vnext": []any{map[string]any{"address": host, "port": port, "users": []any{user}}}}
	} else {
		ob["settings"] = map[string]any{"servers": []any{map[string]any{"address": host, "port": port, "password": secret}}}
		if q.Get("security") == "" {
			q.Set("security", "tls")
		}
	}
	ob["streamSettings"] = streamSettings(q, host)
	return ob, nil
}

func parseVmess(link string) (map[string]any, error) {
	body, _, _ := strings.Cut(strings.TrimSpace(link[len("vmess://"):]), "#")
	raw, err := decodeB64(body)
	if err != nil {
		return nil, errf(400, "bad_request", "the vmess link could not be decoded")
	}
	var v map[string]any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, errf(400, "bad_request", "the vmess link could not be read")
	}
	str := func(k string) string {
		switch t := v[k].(type) {
		case string:
			return t
		case float64:
			return strconv.Itoa(int(t))
		}
		return ""
	}
	host, port, err := hostPort(str("add"), str("port"))
	if err != nil {
		return nil, err
	}
	aid, _ := strconv.Atoi(firstNonEmpty(str("aid"), "0"))
	ob := map[string]any{"protocol": "vmess", "settings": map[string]any{"vnext": []any{map[string]any{
		"address": host, "port": port,
		"users": []any{map[string]any{"id": str("id"), "alterId": aid, "security": firstNonEmpty(str("scy"), "auto")}},
	}}}}
	q := url.Values{}
	q.Set("type", firstNonEmpty(str("net"), "tcp"))
	q.Set("headerType", str("type"))
	q.Set("host", str("host"))
	q.Set("path", str("path"))
	if q.Get("type") == "grpc" {
		q.Set("serviceName", str("path"))
	}
	q.Set("security", str("tls"))
	q.Set("sni", str("sni"))
	q.Set("alpn", str("alpn"))
	q.Set("fp", str("fp"))
	ob["streamSettings"] = streamSettings(q, host)
	return ob, nil
}

func parseSS(link string) (map[string]any, error) {
	rest := strings.TrimSpace(link[len("ss://"):])
	rest, _, _ = strings.Cut(rest, "#")
	rest, _, _ = strings.Cut(rest, "?")
	var userinfo, addr string
	if at := strings.LastIndex(rest, "@"); at >= 0 {
		userinfo, addr = rest[:at], rest[at+1:]
		if dec, err := decodeB64(userinfo); err == nil && strings.Contains(string(dec), ":") {
			userinfo = string(dec)
		} else if un, err := url.PathUnescape(userinfo); err == nil {
			userinfo = un
		}
	} else {
		dec, err := decodeB64(rest)
		if err != nil {
			return nil, errf(400, "bad_request", "the ss link could not be decoded")
		}
		s := string(dec)
		at := strings.LastIndex(s, "@")
		if at < 0 {
			return nil, errf(400, "bad_request", "the ss link could not be read")
		}
		userinfo, addr = s[:at], s[at+1:]
	}
	method, pass, ok := strings.Cut(userinfo, ":")
	if !ok {
		return nil, errf(400, "bad_request", "the ss link has no method and password")
	}
	h, p, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, errf(400, "bad_request", "the ss link has no valid server address")
	}
	host, port, err := hostPort(h, p)
	if err != nil {
		return nil, err
	}
	return map[string]any{"protocol": "shadowsocks", "settings": map[string]any{"servers": []any{map[string]any{
		"address": host, "port": port, "method": method, "password": pass,
	}}}}, nil
}

func decodeB64(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	s = strings.TrimRight(s, "=")
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.RawURLEncoding.DecodeString(s)
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// streamSettings maps the common share-link parameters onto Xray's streamSettings.
func streamSettings(q url.Values, server string) map[string]any {
	network := strings.ToLower(firstNonEmpty(q.Get("type"), "tcp"))
	switch network {
	case "raw":
		network = "tcp"
	case "splithttp":
		network = "xhttp"
	case "h2":
		network = "http"
	}
	ss := map[string]any{"network": network}
	host, path := q.Get("host"), q.Get("path")
	switch network {
	case "ws":
		ws := map[string]any{"path": firstNonEmpty(path, "/")}
		if host != "" {
			ws["host"] = host
		}
		ss["wsSettings"] = ws
	case "grpc":
		g := map[string]any{"serviceName": firstNonEmpty(q.Get("serviceName"), path)}
		if q.Get("mode") == "multi" {
			g["multiMode"] = true
		}
		if a := q.Get("authority"); a != "" {
			g["authority"] = a
		}
		ss["grpcSettings"] = g
	case "httpupgrade":
		h := map[string]any{"path": firstNonEmpty(path, "/")}
		if host != "" {
			h["host"] = host
		}
		ss["httpupgradeSettings"] = h
	case "xhttp":
		h := map[string]any{"path": firstNonEmpty(path, "/")}
		if host != "" {
			h["host"] = host
		}
		if m := q.Get("mode"); m != "" {
			h["mode"] = m
		}
		ss["xhttpSettings"] = h
	case "http":
		h := map[string]any{"path": firstNonEmpty(path, "/")}
		if host != "" {
			h["host"] = strings.Split(host, ",")
		}
		ss["httpSettings"] = h
	case "kcp":
		k := map[string]any{"header": map[string]any{"type": firstNonEmpty(q.Get("headerType"), "none")}}
		if seed := q.Get("seed"); seed != "" {
			k["seed"] = seed
		}
		ss["kcpSettings"] = k
	case "tcp":
		if q.Get("headerType") == "http" {
			req := map[string]any{"path": []string{firstNonEmpty(path, "/")}}
			if host != "" {
				req["headers"] = map[string]any{"Host": strings.Split(host, ",")}
			}
			ss["tcpSettings"] = map[string]any{"header": map[string]any{"type": "http", "request": req}}
		}
	}
	sni := firstNonEmpty(q.Get("sni"), q.Get("peer"), host, server)
	switch strings.ToLower(q.Get("security")) {
	case "tls":
		t := map[string]any{"serverName": sni}
		if fp := q.Get("fp"); fp != "" {
			t["fingerprint"] = fp
		}
		if a := q.Get("alpn"); a != "" {
			t["alpn"] = strings.Split(a, ",")
		}
		if q.Get("allowInsecure") == "1" || q.Get("insecure") == "1" {
			t["allowInsecure"] = true
		}
		ss["security"] = "tls"
		ss["tlsSettings"] = t
	case "reality":
		r := map[string]any{
			"serverName":  firstNonEmpty(q.Get("sni"), server),
			"fingerprint": firstNonEmpty(q.Get("fp"), "chrome"),
			"publicKey":   firstNonEmpty(q.Get("pbk"), q.Get("publicKey")),
			"shortId":     firstNonEmpty(q.Get("sid"), q.Get("shortId")),
		}
		if spx := q.Get("spx"); spx != "" {
			r["spiderX"] = spx
		}
		ss["security"] = "reality"
		ss["realitySettings"] = r
	default:
		ss["security"] = "none"
	}
	return ss
}

// linkSummary describes a share link for the admin panel without echoing its secret.
func linkSummary(link string) map[string]any {
	link = strings.TrimSpace(link)
	if link == "" {
		return nil
	}
	ob, err := xrayOutbound(link)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	var o struct {
		Protocol string `json:"protocol"`
		Settings struct {
			Vnext []struct {
				Address string
				Port    int
			} `json:"vnext"`
			Servers []struct {
				Address string
				Port    int
			} `json:"servers"`
		} `json:"settings"`
		Stream struct {
			Network  string `json:"network"`
			Security string `json:"security"`
		} `json:"streamSettings"`
	}
	json.Unmarshal(ob, &o)
	addr := ""
	if len(o.Settings.Vnext) > 0 {
		addr = net.JoinHostPort(o.Settings.Vnext[0].Address, strconv.Itoa(o.Settings.Vnext[0].Port))
	} else if len(o.Settings.Servers) > 0 {
		addr = net.JoinHostPort(o.Settings.Servers[0].Address, strconv.Itoa(o.Settings.Servers[0].Port))
	}
	name := ""
	if _, frag, ok := strings.Cut(link, "#"); ok && !strings.HasPrefix(link, "{") {
		name, _ = url.PathUnescape(frag)
	}
	return map[string]any{"protocol": o.Protocol, "address": addr, "network": o.Stream.Network, "security": o.Stream.Security, "name": name}
}

// runXrayConfigCommand prints the Xray outbound a link turns into:  neochat xray-config <link>
func runXrayConfigCommand(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "usage: neochat xray-config <vless://… | vmess://… | trojan://… | ss://…>")
		os.Exit(2)
	}
	ob, err := xrayOutbound(args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var v any
	json.Unmarshal(ob, &v)
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}
