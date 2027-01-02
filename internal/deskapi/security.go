package deskapi

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultAppOrigin is the custom Electron app protocol origin used by packaged Kairos Desk builds.
	DefaultAppOrigin = "kairos-app://desk"

	wsSubprotocolV1           = "kairos-desk.v1"
	wsTicketSubprotocolPrefix = "kairos-ticket."
	wsTicketBytes             = 32
	wsTicketTTL               = 30 * time.Second
	wsTicketMaxEntries        = 64
)

// ValidateAllowedOrigin validates and normalizes an explicit Desk API origin.
// Only DefaultAppOrigin and loopback http/https origins are accepted; null, *,
// credentials, paths, and non-loopback hosts are rejected.
func ValidateAllowedOrigin(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "null") || trimmed == "*" {
		return "", fmt.Errorf("invalid origin %q", raw)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid origin %q: %w", raw, err)
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return "", fmt.Errorf("origin %q must not contain credentials, path, query, or fragment", raw)
	}
	if u.Path == "/" {
		return "", fmt.Errorf("origin %q must not contain a trailing slash", raw)
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Host)
	if scheme == "kairos-app" && host == "desk" {
		return DefaultAppOrigin, nil
	}
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("unsupported origin scheme %q", u.Scheme)
	}
	hostname := strings.ToLower(u.Hostname())
	if !isLoopbackHostname(hostname) {
		return "", fmt.Errorf("non-loopback origin host %q is not allowed", hostname)
	}
	if portStr := u.Port(); portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return "", fmt.Errorf("invalid origin port %q", portStr)
		}
	}
	return scheme + "://" + host, nil
}

func isLoopbackHostname(hostname string) bool {
	switch strings.ToLower(strings.TrimSpace(hostname)) {
	case "127.0.0.1", "::1", "localhost":
		return true
	default:
		return false
	}
}

// SetBoundPort records the TCP listener port so HTTP Host header validation
// enforces exact port matching against DNS rebinding.
func (s *Server) SetBoundPort(port int) {
	if s == nil {
		return
	}
	s.securityMu.Lock()
	s.boundPort = port
	s.securityMu.Unlock()
}

// SetAllowedOrigins configures additional explicitly allowed loopback origins
// (e.g. Vite dev server) alongside DefaultAppOrigin.
func (s *Server) SetAllowedOrigins(origins []string) error {
	if s == nil {
		return nil
	}
	next := map[string]struct{}{
		DefaultAppOrigin: {},
	}
	for _, raw := range origins {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		norm, err := ValidateAllowedOrigin(raw)
		if err != nil {
			return err
		}
		next[norm] = struct{}{}
	}
	s.securityMu.Lock()
	s.allowedOrigins = next
	s.securityMu.Unlock()
	return nil
}

func (s *Server) isAllowedOrigin(origin string) (string, bool) {
	norm, err := ValidateAllowedOrigin(origin)
	if err != nil {
		return "", false
	}
	s.securityMu.RLock()
	_, ok := s.allowedOrigins[norm]
	s.securityMu.RUnlock()
	if !ok {
		return "", false
	}
	return norm, true
}

func (s *Server) wsOriginPatterns() []string {
	s.securityMu.RLock()
	origins := make([]string, 0, len(s.allowedOrigins))
	for orig := range s.allowedOrigins {
		origins = append(origins, escapePathMatchPattern(orig))
	}
	s.securityMu.RUnlock()
	sort.Strings(origins)
	return origins
}

func escapePathMatchPattern(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 4)
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\', '*', '?', '[', ']':
			b.WriteByte('\\')
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func (s *Server) isAllowedHost(r *http.Request) bool {
	rawHost := strings.TrimSpace(r.Host)
	if rawHost == "" {
		return false
	}

	var host string
	var port int
	switch {
	case strings.HasPrefix(rawHost, "[") && strings.HasSuffix(rawHost, "]"):
		host = rawHost[1 : len(rawHost)-1]
	case strings.Contains(rawHost, ":"):
		h, pStr, err := net.SplitHostPort(rawHost)
		if err != nil {
			return false
		}
		p, err := strconv.Atoi(pStr)
		if err != nil || p < 1 || p > 65535 {
			return false
		}
		host = h
		port = p
	default:
		host = rawHost
	}

	if !isLoopbackHostname(host) {
		return false
	}

	expectedPort := s.expectedPortForRequest(r)
	if expectedPort > 0 {
		if port == 0 {
			return expectedPort == 80
		}
		return port == expectedPort
	}
	return true
}

func (s *Server) expectedPortForRequest(r *http.Request) int {
	s.securityMu.RLock()
	port := s.boundPort
	s.securityMu.RUnlock()
	if port > 0 {
		return port
	}
	if localAddr, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr); ok && localAddr != nil {
		if tcpAddr, ok := localAddr.(*net.TCPAddr); ok && tcpAddr.Port > 0 {
			return tcpAddr.Port
		}
		if _, pStr, err := net.SplitHostPort(localAddr.String()); err == nil {
			if p, err := strconv.Atoi(pStr); err == nil && p > 0 {
				return p
			}
		}
	}
	return 0
}

func (s *Server) isAuthorizedBearer(r *http.Request) bool {
	if s.token == "" {
		return false
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) <= 7 || !strings.EqualFold(auth[:7], "Bearer ") {
		return false
	}
	got := strings.TrimSpace(auth[7:])
	if len(got) != len(s.token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1
}

func (s *Server) handleWSTicket(w http.ResponseWriter, _ *http.Request) {
	ticket, expiresAt, err := s.issueWSTicket()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to issue websocket ticket", "WS_TICKET_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ticket":     ticket,
		"expires_at": expiresAt.UnixMilli(),
	})
}

func (s *Server) issueWSTicket() (string, time.Time, error) {
	buf := make([]byte, wsTicketBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", time.Time{}, err
	}
	ticket := hex.EncodeToString(buf)
	now := time.Now()
	expiresAt := now.Add(wsTicketTTL)

	s.wsTicketsMu.Lock()
	defer s.wsTicketsMu.Unlock()
	if s.wsTickets == nil {
		s.wsTickets = make(map[string]time.Time)
	}
	for k, exp := range s.wsTickets {
		if !now.Before(exp) {
			delete(s.wsTickets, k)
		}
	}
	for len(s.wsTickets) >= wsTicketMaxEntries {
		var oldestKey string
		var oldestExp time.Time
		for k, exp := range s.wsTickets {
			if oldestKey == "" || exp.Before(oldestExp) {
				oldestKey = k
				oldestExp = exp
			}
		}
		if oldestKey == "" {
			break
		}
		delete(s.wsTickets, oldestKey)
	}
	s.wsTickets[ticket] = expiresAt
	return ticket, expiresAt, nil
}

func (s *Server) consumeWSTicket(ticket string) bool {
	if s.token == "" {
		return false
	}
	t := strings.TrimSpace(ticket)
	if t == "" {
		return false
	}
	now := time.Now()
	s.wsTicketsMu.Lock()
	defer s.wsTicketsMu.Unlock()
	for k, exp := range s.wsTickets {
		if !now.Before(exp) {
			delete(s.wsTickets, k)
		}
	}
	exp, ok := s.wsTickets[t]
	if !ok {
		return false
	}
	delete(s.wsTickets, t)
	return now.Before(exp)
}

func extractWSTicketSubprotocol(r *http.Request) (ticket string, hasV1 bool) {
	for _, hdr := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, part := range strings.Split(hdr, ",") {
			token := strings.TrimSpace(part)
			if token == "" {
				continue
			}
			if strings.EqualFold(token, wsSubprotocolV1) {
				hasV1 = true
				continue
			}
			if strings.HasPrefix(token, wsTicketSubprotocolPrefix) && ticket == "" {
				ticket = strings.TrimPrefix(token, wsTicketSubprotocolPrefix)
			}
		}
	}
	return ticket, hasV1
}

func (s *Server) isAuthorizedWS(r *http.Request) bool {
	if s.token == "" {
		return false
	}
	if r.URL.Query().Has("token") {
		return false
	}
	if s.isAuthorizedBearer(r) {
		return true
	}
	ticket, hasV1 := extractWSTicketSubprotocol(r)
	if !hasV1 || ticket == "" {
		return false
	}
	return s.consumeWSTicket(ticket)
}
