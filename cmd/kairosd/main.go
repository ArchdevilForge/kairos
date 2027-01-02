package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/config"
	"github.com/ArchdevilForge/kairos/internal/deskapi"
	"github.com/ArchdevilForge/kairos/internal/engine"
	"github.com/ArchdevilForge/kairos/internal/notify"
	"github.com/ArchdevilForge/kairos/internal/types"
	"go.yaml.in/yaml/v3"
)

// pipelineRunner is the slice of engine.Pipeline that the daemon lifecycle
// needs; run is tested against a fake implementation.
type pipelineRunner interface {
	Start(ctx context.Context) error
	Stop()
	Close()
}

// shutdownGrace bounds how long run waits for Pipeline.Start to return after
// a stop request before forcing exit.
const shutdownGrace = 15 * time.Second

// errPipelineExited marks a pipeline that returned without a shutdown
// request — the daemon must exit non-zero so the supervisor restarts it
// instead of leaving a falsely-healthy process behind.
var errPipelineExited = errors.New("pipeline exited while daemon was expected to keep running")

// run owns the daemon lifecycle: it starts the pipeline, waits for either an
// OS shutdown signal (ctx cancelled) or an early pipeline exit, and shuts
// down in order: stop → wait for goroutines → close exchanges.
func run(ctx context.Context, p pipelineRunner) error {
	errCh := make(chan error, 1)
	go func() {
		errCh <- p.Start(ctx)
	}()

	var startErr error
	var early bool

	select {
	case <-ctx.Done():
		slog.Info("shutdown signal received")
		p.Stop()
		select {
		case startErr = <-errCh:
		case <-time.After(shutdownGrace):
			p.Close()
			return fmt.Errorf("shutdown timed out after %s", shutdownGrace)
		}
	case startErr = <-errCh:
		// Pipeline returned on its own: never a healthy state for a daemon.
		early = true
		p.Stop()
	}

	p.Close()

	if startErr != nil && !errors.Is(startErr, context.Canceled) {
		return startErr
	}
	if early {
		return errPipelineExited
	}
	return nil
}

func main() {
	cfgPath := flag.String("config", "config.yaml", "path to config YAML file")
	deskListen := flag.String("desk-listen", "", "local loopback HTTP/WS listen address for Kairos Desk (e.g. 127.0.0.1:0)")
	deskTokenStdin := flag.Bool("desk-token-stdin", false, "read Kairos Desk API bearer token from stdin instead of KAIROS_DESK_TOKEN or random generation")
	deskAllowOrigin := flag.String("desk-allow-origin", "", "comma-separated extra loopback origins allowed to access Desk API (or set KAIROS_DESK_ALLOWED_ORIGINS)")
	flag.Parse()

	if err := runMain(*cfgPath, *deskListen, *deskTokenStdin, *deskAllowOrigin); err != nil {
		log.Fatalf("%v", err)
	}
}

func runMain(cfgPath, deskListen string, deskTokenStdin bool, deskAllowOrigin string) error {
	listenAddr := strings.TrimSpace(deskListen)
	var allowedOrigins []string
	if listenAddr != "" {
		if err := validateDeskListenAddr(listenAddr); err != nil {
			return fmt.Errorf("invalid --desk-listen %q: %w", listenAddr, err)
		}
		var err error
		allowedOrigins, err = parseAllowedOrigins(deskAllowOrigin, os.Getenv("KAIROS_DESK_ALLOWED_ORIGINS"))
		if err != nil {
			return fmt.Errorf("invalid desk allowed origins: %w", err)
		}
	}

	cfg, err := loadDaemonConfig(cfgPath, listenAddr != "")
	if err != nil {
		return fmt.Errorf("config load: %w", err)
	}

	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{
		Level:     slog.LevelInfo,
		AddSource: true,
	})))

	slog.Info("starting kairosd", "primary", cfg.Exchanges.Primary, "realtime", cfg.DataManager.Exchanges)

	var tg *notify.TelegramClient
	if cfg.Telegram.Enabled && cfg.Telegram.BotToken != "" && cfg.Telegram.ChatID != "" {
		chatID, err := parseChatID(cfg.Telegram.ChatID)
		if err != nil {
			slog.Warn("telegram disabled: invalid chat ID", "error", err)
		} else {
			tg, err = notify.NewTelegramClient(cfg.Telegram.BotToken, chatID)
			if err != nil {
				slog.Warn("telegram disabled", "error", err)
			}
		}
	}

	var ding *notify.DingTalkClient
	if cfg.DingTalk.Enabled && cfg.DingTalk.WebhookURL != "" {
		var err error
		ding, err = notify.NewDingTalkClient(cfg.DingTalk.WebhookURL, cfg.DingTalk.Secret)
		if err != nil {
			slog.Warn("dingtalk disabled", "error", err)
			ding = nil
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	pipeline := engine.NewPipeline(cfg, tg)
	if ding != nil {
		pipeline.SetDingTalk(ding)
	}

	var (
		cacheStore *cache.Store
		deskSrv    *deskapi.Server
		httpSrv    *http.Server
	)
	if listenAddr != "" {
		if err := pipeline.EnsureDeskStorage(); err != nil {
			return fmt.Errorf("desk storage init: %w", err)
		}
		cacheStore, err = cache.OpenFromStorageConfig(cfg.Storage)
		if err != nil {
			return fmt.Errorf("desk cache init: %w", err)
		}
		defer func() { _ = cacheStore.Close() }()
		pipeline.SetCacheStore(cacheStore)

		token, err := resolveDeskToken(deskTokenStdin, os.Stdin, os.Getenv("KAIROS_DESK_TOKEN"))
		if err != nil {
			return fmt.Errorf("desk token: %w", err)
		}

		deskSrv = deskapi.NewServer(pipeline, cacheStore, token)
		if err := deskSrv.SetAllowedOrigins(allowedOrigins); err != nil {
			return fmt.Errorf("desk allowed origins: %w", err)
		}
		pipeline.SetDesktopObserver(deskSrv.Observer())
		deskSrv.StartBackgroundLoops()

		ln, err := net.Listen("tcp", listenAddr)
		if err != nil {
			return fmt.Errorf("desk listen %s: %w", listenAddr, err)
		}
		if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok && tcpAddr.Port > 0 {
			deskSrv.SetBoundPort(tcpAddr.Port)
		}
		httpSrv = &http.Server{
			Handler:           deskSrv.Handler(),
			ReadHeaderTimeout: 10 * time.Second,
		}
		go func() {
			if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				slog.Error("deskapi server error", "error", err)
			}
		}()

		bound := normalizeBoundAddr(ln.Addr().String())
		readyJSON, err := json.Marshal(map[string]string{
			"url":    "http://" + bound,
			"ws_url": "ws://" + bound + "/api/v1/ws",
			"token":  token,
		})
		if err != nil {
			return fmt.Errorf("marshal KAIROSD_DESK_READY: %w", err)
		}
		fmt.Printf("KAIROSD_DESK_READY %s\n", readyJSON)
		_ = os.Stdout.Sync()
	}

	startMsg := "[ONLINE] kairosd started — monitoring pipeline"
	if tg != nil {
		_ = tg.SendText(ctx, startMsg)
	}
	if ding != nil {
		_ = ding.SendText(ctx, startMsg)
	}

	runErr := run(ctx, pipeline)

	if httpSrv != nil {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = httpSrv.Shutdown(shutCtx)
		shutCancel()
	}
	if deskSrv != nil {
		deskSrv.Close()
	}

	stopMsg := "[OFFLINE] kairosd stopped"
	if runErr != nil {
		stopMsg = fmt.Sprintf("[OFFLINE] kairosd stopped: %v", runErr)
	}
	// The signal context is already cancelled at this point; use a short
	// independent context so the stop notification can still go out.
	msgCtx, msgCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer msgCancel()
	if tg != nil {
		_ = tg.SendText(msgCtx, stopMsg)
	}
	if ding != nil {
		_ = ding.SendText(msgCtx, stopMsg)
	}

	if runErr != nil {
		slog.Error("kairosd exit", "error", runErr)
		return runErr
	}
	slog.Info("shutdown complete")
	return nil
}

func parseChatID(s string) (int64, error) {
	var chatID int64
	_, err := fmt.Sscanf(s, "%d", &chatID)
	return chatID, err
}

func applyDesktopDaemonProfile(cfg *types.Config) {
	applyDesktopDaemonProfileWithExplicit(cfg, false, false)
}

func applyDesktopDaemonProfileWithExplicit(cfg *types.Config, explicitGateQuiet, explicitInPlay bool) {
	if cfg == nil {
		return
	}
	cfg.MarketPulse.Enabled = true
	cfg.MarketPulse.ShadowMode = false
	if !explicitGateQuiet {
		cfg.MarketPulse.GateIndividualAlertsWhenQuiet = true
	}
	if cfg.MarketPulse.Stress.MinMedianReturnPct < 0.85 {
		cfg.MarketPulse.Stress.MinMedianReturnPct = 0.85
	}
	if cfg.MarketPulse.Leaders.Limit > 3 || cfg.MarketPulse.Leaders.Limit <= 0 {
		cfg.MarketPulse.Leaders.Limit = 3
	}
	if !explicitInPlay {
		cfg.InPlay.Enabled = true
	}
	cfg.Opportunity.Enabled = true
	cfg.Notice.Enabled = true
}

func detectExplicitDesktopKeys(cfgPath string) (explicitGateQuiet, explicitInPlay bool) {
	raw, err := os.ReadFile(cfgPath) //nolint:gosec // G304: explicit CLI config file path
	if err != nil {
		return false, false
	}
	var root map[string]any
	if err := yaml.Unmarshal(raw, &root); err != nil {
		return false, false
	}
	if mp := nestedMapFold(root, "marketPulse"); mp != nil {
		_, explicitGateQuiet = lookupFold(mp, "gateIndividualAlertsWhenQuiet")
	}
	if ip := nestedMapFold(root, "inPlay"); ip != nil {
		_, explicitInPlay = lookupFold(ip, "enabled")
	}
	return explicitGateQuiet, explicitInPlay
}

func nestedMapFold(m map[string]any, key string) map[string]any {
	v, ok := lookupFold(m, key)
	if !ok {
		return nil
	}
	sub, _ := v.(map[string]any)
	return sub
}

func lookupFold(m map[string]any, key string) (any, bool) {
	for k, v := range m {
		if strings.EqualFold(k, key) {
			return v, true
		}
	}
	return nil, false
}

func loadDaemonConfig(cfgPath string, deskFallback bool) (*types.Config, error) {
	if deskFallback {
		if _, err := os.Stat(cfgPath); errors.Is(err, os.ErrNotExist) {
			cfg, err := config.LoadString("")
			if err != nil {
				return nil, err
			}
			applyDesktopDaemonProfile(cfg)
			return cfg, nil
		}
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return nil, err
	}
	if deskFallback {
		explicitGateQuiet, explicitInPlay := detectExplicitDesktopKeys(cfgPath)
		applyDesktopDaemonProfileWithExplicit(cfg, explicitGateQuiet, explicitInPlay)
	}
	return cfg, nil
}

func validateDeskListenAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("expected host:port loopback address: %w", err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("invalid port %q", portStr)
	}
	if host == "" {
		return errors.New("loopback IP address is required (e.g. 127.0.0.1:0 or [::1]:9530)")
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("non-loopback bind host %q is not allowed; use 127.0.0.1 or [::1]", host)
	}
	return nil
}

func resolveDeskToken(fromStdin bool, stdin io.Reader, envToken string) (string, error) {
	if fromStdin {
		if stdin == nil {
			return "", errors.New("stdin reader is unavailable")
		}
		reader := bufio.NewReader(io.LimitReader(stdin, 4096))
		line, err := reader.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", fmt.Errorf("read token from stdin: %w", err)
		}
		token := strings.TrimSpace(line)
		if token == "" {
			return "", errors.New("desk token from stdin is empty")
		}
		return token, nil
	}
	if token := strings.TrimSpace(envToken); token != "" {
		return token, nil
	}
	token, err := randomHexToken(16)
	if err != nil {
		return "", fmt.Errorf("generate desk token: %w", err)
	}
	return token, nil
}

func parseAllowedOrigins(flagVal, envVal string) ([]string, error) {
	var out []string
	seen := make(map[string]struct{})
	for _, rawList := range []string{envVal, flagVal} {
		for _, part := range strings.Split(rawList, ",") {
			trimmed := strings.TrimSpace(part)
			if trimmed == "" {
				continue
			}
			norm, err := deskapi.ValidateAllowedOrigin(trimmed)
			if err != nil {
				return nil, err
			}
			if _, ok := seen[norm]; !ok {
				seen[norm] = struct{}{}
				out = append(out, norm)
			}
		}
	}
	return out, nil
}

func randomHexToken(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func normalizeBoundAddr(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, port)
}
