package trainer

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ArchdevilForge/kairos/internal/cache"
	"github.com/ArchdevilForge/kairos/internal/cycle"
	"github.com/ArchdevilForge/kairos/internal/evaluation"
	"github.com/ArchdevilForge/kairos/internal/types"
)

const (
	PackFormatVersion = "train_pack.v1"
	visionBaseURL     = "https://data.binance.vision/data/futures/um/monthly/klines"
)

var (
	maxVisionZipBytes            int64 = 128 << 20 // 128 MiB compressed Binance Vision ZIP download
	maxZipEntries                      = 64
	maxZipEntryUncompressedBytes int64 = 64 << 20  // 64 MiB per CSV entry
	maxZipTotalUncompressedBytes int64 = 128 << 20 // 128 MiB total across all ZIP entries
	maxZipCandleRows                   = 100_000   // well above 31*1440 = 44,640 1m bars/month

	maxManifestBytes              int64 = 4 << 20   // 4 MiB manifest.json cap
	maxScenariosUncompressedBytes int64 = 128 << 20 // 128 MiB uncompressed scenarios.jsonl cap
	maxScenarioCount                    = 50_000    // max scenarios per offline pack
)

// ErrInvalidPackID is returned when a training pack ID is empty or unsafe for filesystem paths.
var ErrInvalidPackID = errors.New("invalid pack_id: must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

var (
	validPackIDRe          = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	validSHA256Re          = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	validVisionSymbolRe    = regexp.MustCompile(`^[A-Z0-9]{2,32}$`)
	validVisionYearMonthRe = regexp.MustCompile(`^\d{4}-(0[1-9]|1[0-2])$`)

	allowedVisionTimeframes = map[string]bool{
		"1m":  true,
		"3m":  true,
		"5m":  true,
		"15m": true,
		"30m": true,
		"1h":  true,
		"2h":  true,
		"4h":  true,
		"6h":  true,
		"8h":  true,
		"12h": true,
		"1d":  true,
		"3d":  true,
		"1w":  true,
		"1mo": true,
	}
)

// ValidatePackID verifies that packID is a safe single-segment directory name.
func ValidatePackID(packID string) error {
	if packID == "" || strings.ContainsAny(packID, `/\`) || packID == "." || packID == ".." {
		return ErrInvalidPackID
	}
	if !validPackIDRe.MatchString(packID) {
		return ErrInvalidPackID
	}
	return nil
}

// DefaultVisionSymbols returns a curated 32-symbol universe including delisted coins (FTT, LUNA)
// to eliminate survivorship bias in double-blind training.
func DefaultVisionSymbols() []string {
	return []string{
		"BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT",
		"SUIUSDT", "AVAXUSDT", "LINKUSDT", "ARBUSDT", "OPUSDT", "NEARUSDT",
		"APTUSDT", "INJUSDT", "TIAUSDT", "WIFUSDT", "PEPEUSDT", "ORDIUSDT",
		"SEIUSDT", "FETUSDT", "AAVEUSDT", "UNIUSDT", "LTCUSDT", "BCHUSDT",
		"ATOMUSDT", "DOTUSDT", "FILUSDT", "ADAUSDT", "TONUSDT", "ENAUSDT",
		"FTTUSDT", "LUNAUSDT",
	}
}

// DefaultPacksDir returns the canonical directory where offline packs are stored.
func DefaultPacksDir() string {
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "kairos", "train-packs")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(".", "data", "train-packs")
	}
	return filepath.Join(home, ".local", "share", "kairos", "train-packs")
}

// PackStore manages reading and writing offline scenario packs on disk.
type PackStore struct {
	BaseDir string
}

// NewPackStore creates a PackStore rooted at baseDir (defaults to DefaultPacksDir).
func NewPackStore(baseDir string) *PackStore {
	if strings.TrimSpace(baseDir) == "" {
		baseDir = DefaultPacksDir()
	}
	return &PackStore{BaseDir: baseDir}
}

// openPackRoot validates packID, rejects symlinked pack directories, optionally
// creates ps.BaseDir and the pack directory, and returns a path-confined *os.Root.
func (ps *PackStore) openPackRoot(packID string, create bool) (*os.Root, error) {
	if err := ValidatePackID(packID); err != nil {
		return nil, err
	}
	if create {
		if err := os.MkdirAll(ps.BaseDir, 0o750); err != nil {
			return nil, err
		}
	}
	baseRoot, err := os.OpenRoot(ps.BaseDir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = baseRoot.Close() }()

	if info, lstatErr := baseRoot.Lstat(packID); lstatErr == nil {
		if info.Mode()&fs.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: symlink not allowed", ErrInvalidPackID)
		}
	} else if !errors.Is(lstatErr, fs.ErrNotExist) {
		return nil, lstatErr
	}

	if create {
		if err := baseRoot.MkdirAll(packID, 0o750); err != nil {
			return nil, err
		}
	}
	return baseRoot.OpenRoot(packID)
}

// ListPacks enumerates all valid offline training packs on disk.
func (ps *PackStore) ListPacks() ([]PackManifest, error) {
	entries, err := os.ReadDir(ps.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []PackManifest{}, nil
		}
		return nil, err
	}
	var out []PackManifest
	for _, e := range entries {
		if e.Type()&fs.ModeSymlink != 0 || !e.IsDir() {
			continue
		}
		if err := ValidatePackID(e.Name()); err != nil {
			continue
		}
		m, err := ps.ReadManifest(e.Name())
		if err != nil {
			continue
		}
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, nil
}

type overflowLimitReader struct {
	lr       io.Reader
	limit    int64
	read     int64
	overflow error
}

func newOverflowLimitReader(r io.Reader, limit int64, overflowErr error) *overflowLimitReader {
	return &overflowLimitReader{
		lr:       io.LimitReader(r, limit+1),
		limit:    limit,
		overflow: overflowErr,
	}
}

func (o *overflowLimitReader) Read(p []byte) (int, error) {
	n, err := o.lr.Read(p)
	o.read += int64(n)
	if o.read > o.limit {
		return 0, o.overflow
	}
	return n, err
}

func openRegularFileNoFollow(root *os.Root, name string) (*os.File, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: symlink not allowed", ErrInvalidPackID)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("pack file must be a regular file")
	}
	f, err := root.OpenFile(name, os.O_RDONLY|openNoFollowFlag, 0)
	if err != nil {
		return nil, err
	}
	finfo, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !finfo.Mode().IsRegular() {
		_ = f.Close()
		return nil, fmt.Errorf("pack file must be a regular file")
	}
	if !os.SameFile(info, finfo) {
		_ = f.Close()
		return nil, fmt.Errorf("pack file changed during open")
	}
	return f, nil
}

func ensureNotSymlinkOrNonRegular(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return fmt.Errorf("%w: symlink not allowed", ErrInvalidPackID)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("pack target must be a regular file")
	}
	return nil
}

func createTempInRoot(root *os.Root, prefix string) (*os.File, string, error) {
	var suffix [8]byte
	for i := 0; i < 16; i++ {
		if _, err := rand.Read(suffix[:]); err != nil {
			return nil, "", err
		}
		tmpName := fmt.Sprintf("%s.%s.tmp", prefix, hex.EncodeToString(suffix[:]))
		f, err := root.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			if errors.Is(err, fs.ErrExist) {
				continue
			}
			return nil, "", err
		}
		return f, tmpName, nil
	}
	return nil, "", fmt.Errorf("failed to create temporary file in pack directory")
}

func writeFileAtomic(root *os.Root, targetName, tmpPrefix string, writeFn func(*os.File) error) error {
	if err := ensureNotSymlinkOrNonRegular(root, targetName); err != nil {
		return err
	}
	tmpFile, tmpName, err := createTempInRoot(root, tmpPrefix)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpName)
		}
	}()

	if err := writeFn(tmpFile); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := root.Chmod(tmpName, 0o600); err != nil {
		return err
	}
	if err := ensureNotSymlinkOrNonRegular(root, targetName); err != nil {
		return err
	}
	if err := root.Rename(tmpName, targetName); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func noRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func binanceVisionHTTPClient(cli *http.Client) *http.Client {
	if cli == nil {
		return &http.Client{
			Timeout:       45 * time.Second,
			CheckRedirect: noRedirect,
		}
	}
	cloned := *cli
	if cloned.Timeout == 0 {
		cloned.Timeout = 45 * time.Second
	}
	cloned.CheckRedirect = noRedirect
	return &cloned
}

func validateBinanceVisionParams(rawSymbol, tf, yearMonth string) (string, string, string, error) {
	if strings.TrimSpace(rawSymbol) == "" {
		return "", "", "", fmt.Errorf("invalid binance vision symbol %q", rawSymbol)
	}
	sym := toBinanceVisionSymbol(rawSymbol)
	if sym == "USDT" || !validVisionSymbolRe.MatchString(sym) {
		return "", "", "", fmt.Errorf("invalid binance vision symbol %q", rawSymbol)
	}
	cleanTF := strings.TrimSpace(tf)
	if !allowedVisionTimeframes[cleanTF] {
		return "", "", "", fmt.Errorf("invalid binance vision timeframe %q", tf)
	}
	cleanYM := strings.TrimSpace(yearMonth)
	if !validVisionYearMonthRe.MatchString(cleanYM) {
		return "", "", "", fmt.Errorf("invalid binance vision year-month %q", yearMonth)
	}
	return sym, cleanTF, cleanYM, nil
}

// ReadManifest loads manifest.json for a pack.
func (ps *PackStore) ReadManifest(packID string) (PackManifest, error) {
	packRoot, err := ps.openPackRoot(packID, false)
	if err != nil {
		return PackManifest{}, err
	}
	defer func() { _ = packRoot.Close() }()

	f, err := openRegularFileNoFollow(packRoot, "manifest.json")
	if err != nil {
		return PackManifest{}, err
	}
	defer func() { _ = f.Close() }()

	raw, err := io.ReadAll(io.LimitReader(f, maxManifestBytes+1))
	if err != nil {
		return PackManifest{}, err
	}
	if int64(len(raw)) > maxManifestBytes {
		return PackManifest{}, fmt.Errorf("manifest.json exceeds maximum size of %d bytes", maxManifestBytes)
	}
	var m PackManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return PackManifest{}, err
	}
	return m, nil
}

// SavePack writes scenarios.jsonl.gz and manifest.json atomically with SHA-256 verification.
func (ps *PackStore) SavePack(manifest PackManifest, scenarios []Scenario) (PackManifest, error) {
	packRoot, err := ps.openPackRoot(manifest.PackID, true)
	if err != nil {
		return PackManifest{}, err
	}
	defer func() { _ = packRoot.Close() }()

	const (
		scenName     = "scenarios.jsonl.gz"
		manifestName = "manifest.json"
	)
	if err := ensureNotSymlinkOrNonRegular(packRoot, scenName); err != nil {
		return PackManifest{}, err
	}
	if err := ensureNotSymlinkOrNonRegular(packRoot, manifestName); err != nil {
		return PackManifest{}, err
	}

	hasher := sha256.New()
	counts := make(map[ScenarioBucket]int)
	if err := writeFileAtomic(packRoot, scenName, scenName, func(f *os.File) error {
		mw := io.MultiWriter(f, hasher)
		gz := gzip.NewWriter(mw)
		enc := json.NewEncoder(gz)
		for _, sc := range scenarios {
			counts[sc.Bucket]++
			if err := enc.Encode(sc); err != nil {
				_ = gz.Close()
				return err
			}
		}
		return gz.Close()
	}); err != nil {
		return PackManifest{}, err
	}

	manifest.Version = PackFormatVersion
	if manifest.CreatedAt == 0 {
		manifest.CreatedAt = time.Now().Unix()
	}
	manifest.ScenarioCount = len(scenarios)
	manifest.BucketCounts = counts
	manifest.SHA256 = hex.EncodeToString(hasher.Sum(nil))

	mBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return PackManifest{}, err
	}
	if err := writeFileAtomic(packRoot, manifestName, manifestName, func(f *os.File) error {
		_, writeErr := f.Write(mBytes)
		return writeErr
	}); err != nil {
		return PackManifest{}, err
	}
	return manifest, nil
}

// LoadScenarios reads all scenarios from a pack's scenarios.jsonl.gz file.
func (ps *PackStore) LoadScenarios(packID string) ([]Scenario, error) {
	packRoot, err := ps.openPackRoot(packID, false)
	if err != nil {
		return nil, err
	}
	defer func() { _ = packRoot.Close() }()

	manifest, err := ps.ReadManifest(packID)
	if err != nil {
		return nil, err
	}
	expectedHash := strings.ToLower(strings.TrimSpace(manifest.SHA256))
	if !validSHA256Re.MatchString(expectedHash) {
		return nil, fmt.Errorf("invalid pack manifest sha256")
	}

	f, err := openRegularFileNoFollow(packRoot, "scenarios.jsonl.gz")
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		return nil, err
	}
	actualHash := hex.EncodeToString(hasher.Sum(nil))
	if actualHash != expectedHash {
		return nil, fmt.Errorf("pack scenarios sha256 mismatch")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}

	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	defer func() { _ = gz.Close() }()

	bounded := newOverflowLimitReader(
		gz,
		maxScenariosUncompressedBytes,
		fmt.Errorf("pack scenarios exceed maximum uncompressed size of %d bytes", maxScenariosUncompressedBytes),
	)

	var out []Scenario
	sc := bufio.NewScanner(bounded)
	sc.Buffer(make([]byte, 256*1024), 16*1024*1024)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		if len(out) >= maxScenarioCount {
			return nil, fmt.Errorf("pack exceeds maximum scenario count of %d", maxScenarioCount)
		}
		var item Scenario
		if err := json.Unmarshal(line, &item); err != nil {
			return nil, fmt.Errorf("decode scenario: %w", err)
		}
		out = append(out, item)
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// FetchBinanceVisionMonthlyKlines downloads and parses one monthly Binance Vision UM futures kline zip.
// Returns (nil, nil) if the remote archive returns 404 (e.g., symbol not yet listed or already delisted in that month).
func FetchBinanceVisionMonthlyKlines(ctx context.Context, cli *http.Client, rawSymbol, tf, yearMonth string) ([]types.Candle, error) {
	sym, cleanTF, cleanYM, err := validateBinanceVisionParams(rawSymbol, tf, yearMonth)
	if err != nil {
		return nil, err
	}
	cli = binanceVisionHTTPClient(cli)
	url := fmt.Sprintf("%s/%s/%s/%s-%s-%s.zip", visionBaseURL, sym, cleanTF, sym, cleanTF, cleanYM)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := cli.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("binance vision %s returned HTTP %d", url, resp.StatusCode)
	}
	rawZip, err := io.ReadAll(io.LimitReader(resp.Body, maxVisionZipBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(rawZip)) > maxVisionZipBytes {
		return nil, fmt.Errorf("binance vision archive exceeds maximum size of %d bytes", maxVisionZipBytes)
	}
	return ParseBinanceVisionZip(rawZip)
}

// ParseBinanceVisionZip extracts OHLCV candles from a Binance Vision kline zip payload.
func ParseBinanceVisionZip(rawZip []byte) ([]types.Candle, error) {
	zr, err := zip.NewReader(bytes.NewReader(rawZip), int64(len(rawZip)))
	if err != nil {
		return nil, err
	}
	if len(zr.File) > maxZipEntries {
		return nil, fmt.Errorf("zip archive exceeds maximum entry count of %d", maxZipEntries)
	}
	var (
		out               []types.Candle
		totalUncompressed int64
	)
	for _, f := range zr.File {
		if !strings.HasSuffix(strings.ToLower(f.Name), ".csv") {
			continue
		}
		if maxZipEntryUncompressedBytes > 0 && f.UncompressedSize64 > uint64(maxZipEntryUncompressedBytes) {
			return nil, fmt.Errorf("zip entry %q exceeds maximum uncompressed size of %d bytes", f.Name, maxZipEntryUncompressedBytes)
		}
		remainingTotal := maxZipTotalUncompressedBytes - totalUncompressed
		if remainingTotal < 0 {
			return nil, fmt.Errorf("zip archive exceeds maximum total uncompressed size of %d bytes", maxZipTotalUncompressedBytes)
		}
		entryLimit := maxZipEntryUncompressedBytes
		limitErr := fmt.Errorf("zip entry %q exceeds maximum uncompressed size of %d bytes", f.Name, maxZipEntryUncompressedBytes)
		if remainingTotal < entryLimit {
			entryLimit = remainingTotal
			limitErr = fmt.Errorf("zip archive exceeds maximum total uncompressed size of %d bytes", maxZipTotalUncompressedBytes)
		}

		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		bounded := newOverflowLimitReader(rc, entryLimit, limitErr)
		r := csv.NewReader(bounded)
		r.FieldsPerRecord = -1
		for {
			rec, err := r.Read()
			if err == io.EOF {
				break
			}
			if err != nil {
				_ = rc.Close()
				return nil, err
			}
			if len(rec) < 8 {
				continue
			}
			openMs, err := strconv.ParseInt(strings.TrimSpace(rec[0]), 10, 64)
			if err != nil {
				// Header line ("open_time,open,high,...")
				continue
			}
			o, err1 := strconv.ParseFloat(rec[1], 64)
			h, err2 := strconv.ParseFloat(rec[2], 64)
			l, err3 := strconv.ParseFloat(rec[3], 64)
			c, err4 := strconv.ParseFloat(rec[4], 64)
			v, err5 := strconv.ParseFloat(rec[5], 64)
			qv, _ := strconv.ParseFloat(rec[7], 64)
			if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil || o <= 0 || c <= 0 {
				continue
			}
			if len(out) >= maxZipCandleRows {
				_ = rc.Close()
				return nil, fmt.Errorf("zip archive exceeds maximum candle rows of %d", maxZipCandleRows)
			}
			out = append(out, types.Candle{
				Timestamp: openMs / 1000,
				Open:      o,
				High:      h,
				Low:       l,
				Close:     c,
				Volume:    v,
				QuoteVol:  qv,
			})
		}
		_ = rc.Close()
		totalUncompressed += bounded.read
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Timestamp < out[j].Timestamp })
	return dedupeCandles(out), nil
}

// MineOptions controls the two-pass automatic scenario miner.
type MineOptions struct {
	Source               string
	MinSpacingBars       int // min 5m spacing between scenarios per symbol (default 36 = 3h)
	MaxPerSymbolBucket   int // cap per (symbol, bucket) to prevent one trend dominating (default 18)
	ForwardHorizonBars5m int // future 5m bars stored for reveal & counterfactual (default 48 = 4h)
	HistoryBars5m        int // pre-cursor 5m bars stored per scenario (default 240)
	OwnTrades            []cache.SyncedTrade
	// HTFSeries supplies optional pre-cached higher-timeframe candles (keyed by symbol -> tf)
	// that predate the 5m window so 15m/1h/4h/1d charts retain full historical context.
	HTFSeries map[string]map[string][]types.Candle
}

// MineScenariosFromSeries runs a two-pass causal feature + outcome scan over multi-symbol 5m series
// and outputs balanced, automatically tagged scenarios across all buckets.
func MineScenariosFromSeries(series5m map[string][]types.Candle, opts MineOptions) []Scenario {
	if opts.MinSpacingBars <= 0 {
		opts.MinSpacingBars = 36
	}
	if opts.MaxPerSymbolBucket <= 0 {
		opts.MaxPerSymbolBucket = 18
	}
	if opts.ForwardHorizonBars5m <= 0 {
		opts.ForwardHorizonBars5m = 48
	}
	if opts.HistoryBars5m <= 0 {
		opts.HistoryBars5m = 240
	}
	if opts.Source == "" {
		opts.Source = "binance_vision"
	}

	symbols := make([]string, 0, len(series5m))
	for sym, bars := range series5m {
		if len(bars) >= 120 {
			symbols = append(symbols, sym)
		}
	}
	sort.Strings(symbols)
	if len(symbols) == 0 {
		return nil
	}

	// Pre-index 5m bars by timestamp for fast cross-sectional breadth & benchmark alignment.
	bySymTS := make(map[string]map[int64]int, len(symbols))
	for _, sym := range symbols {
		bars := series5m[sym]
		m := make(map[int64]int, len(bars))
		for i, b := range bars {
			m[b.Timestamp] = i
		}
		bySymTS[sym] = m
	}

	// Pre-aggregate higher timeframes strictly from closed 5m bars, merging any pre-cached
	// HTF history so long-range context is preserved (closed 5m aggregations win on overlap).
	htfBySym := make(map[string]map[string][]types.Candle, len(symbols))
	for _, sym := range symbols {
		bars := series5m[sym]
		extra := opts.HTFSeries[sym]
		htfBySym[sym] = map[string][]types.Candle{
			"15m": mergeHTFCandles(extra["15m"], AggregateClosedCandles(bars, 300, 900)),
			"1h":  mergeHTFCandles(extra["1h"], AggregateClosedCandles(bars, 300, 3600)),
			"4h":  mergeHTFCandles(extra["4h"], AggregateClosedCandles(bars, 300, 14400)),
			"1d":  mergeHTFCandles(extra["1d"], AggregateClosedCandles(bars, 300, 86400)),
		}
	}

	// Determine benchmark symbol (prefer BTC).
	benchSym := symbols[0]
	for _, sym := range symbols {
		if strings.HasPrefix(strings.ToUpper(sym), "BTC") {
			benchSym = sym
			break
		}
	}

	var mined []Scenario
	for _, sym := range symbols {
		bars := series5m[sym]
		lastIdxByBucket := make(map[ScenarioBucket]int)
		countByBucket := make(map[ScenarioBucket]int)
		lastAnyIdx := -opts.MinSpacingBars

		// Start after warmup; leave ForwardHorizonBars5m for reveal outcome.
		startIdx := opts.HistoryBars5m
		if startIdx > len(bars)-opts.ForwardHorizonBars5m-2 {
			startIdx = maxInt(60, len(bars)/3)
		}
		endIdx := len(bars) - opts.ForwardHorizonBars5m - 1
		if endIdx <= startIdx {
			continue
		}

		for i := startIdx; i <= endIdx; i += 3 {
			if i-lastAnyIdx < opts.MinSpacingBars/2 {
				continue
			}
			cur := bars[i]
			cursorTS := cur.Timestamp + 300 // strict close timestamp of bars[i]
			atrPct := rollingATRPct(bars, i, 14)
			if atrPct <= 0.0005 || cur.Close <= 0 {
				continue
			}

			// Compute forward LongR and ShortR via Kairos's own counterfactual engine.
			fwd := bars[i+1 : i+1+opts.ForwardHorizonBars5m]
			longR, shortR := computeLongShortMechR(sym, cur.Close, atrPct, fwd)

			// Classify bucket objectively from structure + forward R distribution.
			bucket, ok := classifyCandidateBucket(bars, i, atrPct, longR, shortR)
			if !ok {
				continue
			}
			if countByBucket[bucket] >= opts.MaxPerSymbolBucket {
				continue
			}
			if prev, exists := lastIdxByBucket[bucket]; exists && i-prev < opts.MinSpacingBars {
				continue
			}

			bench := buildBenchmarkAt(sym, benchSym, symbols, series5m, bySymTS, cur.Timestamp)
			sc := buildScenarioSlice(sym, opts.Source, cursorTS, bucket, bars, i, htfBySym[sym], fwd, bench, atrPct, longR, shortR, opts.HistoryBars5m)
			mined = append(mined, sc)

			countByBucket[bucket]++
			lastIdxByBucket[bucket] = i
			lastAnyIdx = i
		}
	}

	// Add anonymized own historical trade probes (up to 3 shifted variants per trade).
	for _, tr := range opts.OwnTrades {
		sym := canonicalizePackSymbol(tr.Symbol)
		bars, ok := series5m[sym]
		if !ok {
			// Try raw symbol lookup too.
			bars, ok = series5m[tr.Symbol]
			if !ok {
				continue
			}
			sym = tr.Symbol
		}
		entrySec := (tr.EntryTimeMs / 1000 / 300) * 300
		idx := findNearestCandleIdx(bars, entrySec)
		if idx < 60 || idx+opts.ForwardHorizonBars5m >= len(bars) {
			continue
		}
		for vIdx, shift := range []int{0, -3, 3} {
			candIdx := idx + shift
			if candIdx < 60 || candIdx+opts.ForwardHorizonBars5m >= len(bars) {
				continue
			}
			cur := bars[candIdx]
			if cur.Close <= 0 {
				continue
			}
			cursorTS := cur.Timestamp + 300
			atrPct := rollingATRPct(bars, candIdx, 14)
			fwd := bars[candIdx+1 : candIdx+1+opts.ForwardHorizonBars5m]
			longR, shortR := computeLongShortMechR(sym, cur.Close, atrPct, fwd)
			bench := buildBenchmarkAt(sym, benchSym, symbols, series5m, bySymTS, cur.Timestamp)
			sc := buildScenarioSlice(sym, opts.Source, cursorTS, BucketOwnTradeProbe, bars, candIdx, htfBySym[sym], fwd, bench, atrPct, longR, shortR, opts.HistoryBars5m)
			sc.ID = fmt.Sprintf("own_%s_v%d", tr.ID, vIdx)
			sc.IsOwnTrade = true
			sc.OwnTradeNote = fmt.Sprintf("自有历史实盘探针 (%s %s, NetPnL %.2f USDT, Gate: %s)", tr.Direction, tr.Status, tr.NetPnL, tr.GateCode)
			mined = append(mined, sc)
		}
	}

	return mined
}

func computeLongShortMechR(sym string, entryPrice, atrPct float64, fwd []types.Candle) (float64, float64) {
	if entryPrice <= 0 || len(fwd) == 0 {
		return 0, 0
	}
	evalBars := candlesToEvalBars(fwd)
	stopDist := math.Max(entryPrice*0.008, entryPrice*atrPct*1.8)
	longOut := evaluation.ComputeOutcome(evaluation.PathInput{
		Symbol:          sym,
		Direction:       types.CycleDirectionUp,
		Decision:        types.DecisionAccepted,
		Bars:            evalBars,
		Entry:           entryPrice,
		Stop:            entryPrice - stopDist,
		Target:          entryPrice + stopDist*2.2,
		UseFullFriction: true,
		BarPeriodSec:    300,
	}, evaluation.DefaultHorizons())
	shortOut := evaluation.ComputeOutcome(evaluation.PathInput{
		Symbol:          sym,
		Direction:       types.CycleDirectionDown,
		Decision:        types.DecisionAccepted,
		Bars:            evalBars,
		Entry:           entryPrice,
		Stop:            entryPrice + stopDist,
		Target:          entryPrice - stopDist*2.2,
		UseFullFriction: true,
		BarPeriodSec:    300,
	}, evaluation.DefaultHorizons())
	return longOut.NetR, shortOut.NetR
}

func buildScenarioSlice(
	sym, source string,
	cursorTS int64,
	bucket ScenarioBucket,
	bars5m []types.Candle,
	idx5m int,
	htfMap map[string][]types.Candle,
	fwd5m []types.Candle,
	bench BenchmarkSnapshot,
	atrPct, longR, shortR float64,
	hist5m int,
) Scenario {
	start5m := idx5m - hist5m + 1
	if start5m < 0 {
		start5m = 0
	}
	slice5m := append([]types.Candle(nil), bars5m[start5m:idx5m+1]...)
	barsByTF := map[string][]types.Candle{
		"5m":  slice5m,
		"15m": sliceClosedUpTo(htfMap["15m"], 900, cursorTS, 160),
		"1h":  sliceClosedUpTo(htfMap["1h"], 3600, cursorTS, 140),
		"4h":  sliceClosedUpTo(htfMap["4h"], 14400, cursorTS, 120),
		"1d":  sliceClosedUpTo(htfMap["1d"], 86400, cursorTS, 90),
	}

	// Compute legacy climate label from market cycle (strictly display-only at reveal).
	var season string
	if bench.UpBreadth >= 0.65 {
		season = "SPRING"
	} else if bench.DownBreadth >= 0.65 {
		season = "WINTER"
	} else if math.Abs(bench.MedianReturn1h) < 0.35 {
		season = "WINTER"
	} else {
		season = "AUTUMN"
	}

	waveCluster := fmt.Sprintf("wave_%d", cursorTS/86400)
	return Scenario{
		ID:            fmt.Sprintf("%s_%d_%s", toBinanceVisionSymbol(sym), cursorTS, bucket),
		Symbol:        sym,
		Source:        source,
		CursorTS:      cursorTS,
		Bucket:        bucket,
		WaveClusterID: waveCluster,
		FundingRate:   0.0001,
		ATR15mPct:     roundTo(atrPct*100, 4),
		BarsByTF:      barsByTF,
		FutureBars5m:  append([]types.Candle(nil), fwd5m...),
		Benchmark:     bench,
		LongMechR:     roundTo(longR, 3),
		ShortMechR:    roundTo(shortR, 3),
		LegacySeason:  season,
	}
}

func classifyCandidateBucket(bars []types.Candle, idx int, atrPct, longR, shortR float64) (ScenarioBucket, bool) {
	if idx < 25 {
		return "", false
	}
	cur := bars[idx]
	barRange := cur.High - cur.Low
	body := math.Abs(cur.Close - cur.Open)
	upperWick := cur.High - math.Max(cur.Open, cur.Close)
	lowerWick := math.Min(cur.Open, cur.Close) - cur.Low
	maxWick := math.Max(upperWick, lowerWick)

	// 1. Liquidation wick / extreme volatility spike.
	if atrPct > 0 && barRange/cur.Close > atrPct*2.8 && maxWick > body*1.6 {
		return BucketLiquidationWick, true
	}

	// Compute 20-bar box high/low prior to current bar.
	boxHigh, boxLow := bars[idx-20].High, bars[idx-20].Low
	for k := idx - 20; k < idx; k++ {
		if bars[k].High > boxHigh {
			boxHigh = bars[k].High
		}
		if bars[k].Low < boxLow {
			boxLow = bars[k].Low
		}
	}

	// 2. Fakeout / stop-hunt sweep: swept 20-bar high or low within last 3 bars and reclaimed back inside.
	sweptHighReclaimed := cur.High > boxHigh && cur.Close < boxHigh
	sweptLowReclaimed := cur.Low < boxLow && cur.Close > boxLow
	if sweptHighReclaimed || sweptLowReclaimed {
		return BucketFakeoutTrap, true
	}

	maxR := math.Max(longR, shortR)
	// 3. Dead chop / WINTER Pass trap: neither side yields meaningful positive R.
	if maxR < 0.35 && longR < 0.35 && shortR < 0.35 {
		return BucketChopPass, true
	}

	// 4. Leader pullback / breakout setup: impulse over last 12 bars + shallow pullback holding midpoint.
	ret12 := (cur.Close - bars[idx-12].Close) / bars[idx-12].Close
	ret3 := (cur.Close - bars[idx-3].Close) / bars[idx-3].Close
	if maxR >= 1.0 && ((ret12 > atrPct*3 && ret3 < 0 && ret3 > -ret12*0.55) || (ret12 < -atrPct*3 && ret3 > 0 && ret3 < -ret12*0.55)) {
		return BucketLeaderPullback, true
	}

	// 5. Clean directional trend continuation.
	if maxR >= 1.35 {
		return BucketTrendContinuation, true
	}

	return "", false
}

func buildBenchmarkAt(
	targetSym, benchSym string,
	symbols []string,
	series5m map[string][]types.Candle,
	bySymTS map[string]map[int64]int,
	barOpenTS int64,
) BenchmarkSnapshot {
	type symRet struct {
		sym    string
		r15m   float64
		r1h    float64
		r4h    float64
		series []float64
	}
	var rets []symRet
	var upCnt, downCnt int
	var r1hList []float64

	for _, s := range symbols {
		idx, ok := bySymTS[s][barOpenTS]
		if !ok || idx < 48 {
			continue
		}
		bars := series5m[s]
		cNow := bars[idx].Close
		r15 := pctChange(bars[idx-3].Close, cNow)
		r1h := pctChange(bars[idx-12].Close, cNow)
		r4h := pctChange(bars[idx-48].Close, cNow)
		if r1h > 0.15 {
			upCnt++
		} else if r1h < -0.15 {
			downCnt++
		}
		r1hList = append(r1hList, r1h)
		rets = append(rets, symRet{
			sym:    s,
			r15m:   r15,
			r1h:    r1h,
			r4h:    r4h,
			series: normalizedCloseCurve(bars[idx-23 : idx+1]),
		})
	}

	snap := BenchmarkSnapshot{}
	if len(r1hList) > 0 {
		snap.UpBreadth = float64(upCnt) / float64(len(r1hList))
		snap.DownBreadth = float64(downCnt) / float64(len(r1hList))
		snap.MedianReturn1h = medianFloat(r1hList)
	}

	// Rank target vs peers.
	sort.Slice(rets, func(i, j int) bool { return rets[i].r1h > rets[j].r1h })
	targetRet1h := 0.0
	for i, r := range rets {
		if r.sym == targetSym {
			snap.LeaderRank = i + 1
			snap.LaggardRank = len(rets) - i
			targetRet1h = r.r1h
			break
		}
	}
	snap.RelativeStrPct = targetRet1h - snap.MedianReturn1h
	snap.RelativeWeakPct = snap.MedianReturn1h - targetRet1h

	// Pick up to 3 anonymous peers (excluding target).
	peerIdx := 0
	for _, r := range rets {
		if r.sym == targetSym {
			continue
		}
		peerIdx++
		snap.Peers = append(snap.Peers, PeerSnapshot{
			Alias:        fmt.Sprintf("P%d", peerIdx),
			Change15mPct: roundTo(r.r15m, 2),
			Change1hPct:  roundTo(r.r1h, 2),
			Change4hPct:  roundTo(r.r4h, 2),
			Series:       r.series,
		})
		if peerIdx >= 3 {
			break
		}
	}

	// Normalized benchmark & RS curves (last 48 x 5m bars = 4h).
	if bIdx, ok := bySymTS[benchSym][barOpenTS]; ok && bIdx >= 47 {
		bCurve := normalizedCloseCurve(series5m[benchSym][bIdx-47 : bIdx+1])
		snap.BenchmarkSeries = bCurve
		if tIdx, ok2 := bySymTS[targetSym][barOpenTS]; ok2 && tIdx >= 47 {
			tCurve := normalizedCloseCurve(series5m[targetSym][tIdx-47 : tIdx+1])
			rs := make([]float64, len(bCurve))
			for k := range bCurve {
				rs[k] = roundTo(tCurve[k]-bCurve[k], 3)
			}
			snap.RSSeries = rs
		}
	}

	return snap
}

// AggregateClosedCandles builds strictly complete higher-TF bars from base bars,
// verifying BOTH intact left boundary (slice[0].Timestamp == bucketOpen) and intact right boundary.
func AggregateClosedCandles(base []types.Candle, baseSec, targetSec int64) []types.Candle {
	if len(base) == 0 || baseSec <= 0 || targetSec <= baseSec {
		return nil
	}
	buckets := make(map[int64][]types.Candle)
	var keys []int64
	for _, b := range base {
		bOpen := (b.Timestamp / targetSec) * targetSec
		if _, ok := buckets[bOpen]; !ok {
			keys = append(keys, bOpen)
		}
		buckets[bOpen] = append(buckets[bOpen], b)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	out := make([]types.Candle, 0, len(keys))
	for _, k := range keys {
		grp := buckets[k]
		if len(grp) == 0 {
			continue
		}
		sort.Slice(grp, func(i, j int) bool { return grp[i].Timestamp < grp[j].Timestamp })
		if grp[0].Timestamp != k || grp[len(grp)-1].Timestamp+baseSec < k+targetSec {
			continue
		}
		agg := types.Candle{
			Timestamp: k,
			Open:      grp[0].Open,
			High:      grp[0].High,
			Low:       grp[0].Low,
			Close:     grp[len(grp)-1].Close,
		}
		for _, g := range grp {
			if g.High > agg.High {
				agg.High = g.High
			}
			if g.Low < agg.Low {
				agg.Low = g.Low
			}
			agg.Volume += g.Volume
			agg.QuoteVol += g.QuoteVol
		}
		out = append(out, agg)
	}
	return out
}

// mergeHTFCandles combines pre-cached historical HTF bars with closed 5m-aggregated
// candles in ascending timestamp order. Aggregated bars take precedence on timestamp
// collisions so only settled closed candles appear at the drill boundary.
func mergeHTFCandles(cached, agg []types.Candle) []types.Candle {
	if len(cached) == 0 {
		return agg
	}
	byTS := make(map[int64]types.Candle, len(cached)+len(agg))
	for _, c := range cached {
		if c.Timestamp > 0 && c.Close > 0 {
			byTS[c.Timestamp] = c
		}
	}
	for _, c := range agg {
		if c.Timestamp > 0 && c.Close > 0 {
			byTS[c.Timestamp] = c
		}
	}
	out := make([]types.Candle, 0, len(byTS))
	for _, c := range byTS {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Timestamp < out[j].Timestamp })
	return out
}

func sliceClosedUpTo(bars []types.Candle, tfSec, cursorTS int64, limit int) []types.Candle {
	var out []types.Candle
	for _, b := range bars {
		if b.Timestamp+tfSec <= cursorTS {
			out = append(out, b)
		}
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

func rollingATRPct(bars []types.Candle, idx, n int) float64 {
	if idx < n || n <= 0 {
		return 0
	}
	sum := 0.0
	for k := idx - n + 1; k <= idx; k++ {
		prevClose := bars[k-1].Close
		tr := math.Max(bars[k].High-bars[k].Low, math.Max(math.Abs(bars[k].High-prevClose), math.Abs(bars[k].Low-prevClose)))
		if bars[k].Close > 0 {
			sum += tr / bars[k].Close
		}
	}
	return sum / float64(n)
}

func normalizedCloseCurve(bars []types.Candle) []float64 {
	if len(bars) == 0 || bars[0].Close <= 0 {
		return nil
	}
	base := bars[0].Close
	out := make([]float64, len(bars))
	for i, b := range bars {
		out[i] = roundTo((b.Close/base)*100.0, 3)
	}
	return out
}

func pctChange(from, to float64) float64 {
	if from <= 0 {
		return 0
	}
	return (to - from) / from * 100.0
}

func medianFloat(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	mid := len(cp) / 2
	if len(cp)%2 == 1 {
		return cp[mid]
	}
	return (cp[mid-1] + cp[mid]) / 2.0
}

func candlesToEvalBars(bars []types.Candle) []evaluation.Bar {
	out := make([]evaluation.Bar, len(bars))
	for i, b := range bars {
		out[i] = evaluation.Bar{TS: b.Timestamp, Open: b.Open, High: b.High, Low: b.Low, Close: b.Close}
	}
	return out
}

func dedupeCandles(bars []types.Candle) []types.Candle {
	if len(bars) <= 1 {
		return bars
	}
	out := bars[:0]
	var prevTS int64 = -1
	for _, b := range bars {
		if b.Timestamp == prevTS {
			out[len(out)-1] = b
			continue
		}
		prevTS = b.Timestamp
		out = append(out, b)
	}
	return out
}

func findNearestCandleIdx(bars []types.Candle, ts int64) int {
	idx := sort.Search(len(bars), func(i int) bool { return bars[i].Timestamp >= ts })
	if idx < len(bars) && bars[idx].Timestamp == ts {
		return idx
	}
	if idx > 0 {
		return idx - 1
	}
	return -1
}

func toBinanceVisionSymbol(sym string) string {
	s := strings.ToUpper(strings.TrimSpace(sym))
	s = strings.TrimSuffix(s, ":USDT")
	s = strings.ReplaceAll(s, "/", "")
	s = strings.ReplaceAll(s, "-", "")
	if !strings.HasSuffix(s, "USDT") {
		s += "USDT"
	}
	return s
}

func canonicalizePackSymbol(sym string) string {
	s := toBinanceVisionSymbol(sym)
	return strings.TrimSuffix(s, "USDT") + "/USDT:USDT"
}

func tfDurationSec(tf string) int64 {
	switch tf {
	case "1m":
		return 60
	case "5m":
		return 300
	case "15m":
		return 900
	case "1h":
		return 3600
	case "4h":
		return 14400
	case "1d":
		return 86400
	default:
		return 300
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// BuildCycleMapWarmed runs a bar-by-bar hysteresis warmup over the tail bars so CycleMap matches live Service.
func BuildCycleMapWarmed(symbol string, cursorTS int64, legacy types.MarketPhase, barsByTF map[string][]types.Candle) types.CycleMap {
	svc := cycle.NewService()
	tfs := []string{"1d", "4h", "1h", "15m", "5m"}

	buildSeriesAt := func(cutoff int64) []cycle.Series {
		var series []cycle.Series
		for _, tf := range tfs {
			raw := barsByTF[tf]
			tfSec := tfDurationSec(tf)
			var closed []types.Candle
			for _, c := range raw {
				if c.Timestamp+tfSec <= cutoff {
					closed = append(closed, c)
				}
			}
			if len(closed) < 40 {
				continue
			}
			if len(closed) > 90 {
				closed = closed[len(closed)-90:]
			}
			closes := make([]float64, len(closed))
			highs := make([]float64, len(closed))
			lows := make([]float64, len(closed))
			vols := make([]float64, len(closed))
			for i, c := range closed {
				closes[i], highs[i], lows[i], vols[i] = c.Close, c.High, c.Low, c.Volume
			}
			openTS := closed[len(closed)-1].Timestamp
			series = append(series, cycle.Series{
				Timeframe:        tf,
				Role:             roleForTF(tf),
				LastBarUnix:      openTS,
				LastBarCloseUnix: openTS + tfSec,
				Closes:           closes,
				Highs:            highs,
				Lows:             lows,
				Volumes:          vols,
			})
		}
		return series
	}

	// Warm up hysteresis across the last 8 x 5m steps up to cursorTS.
	for step := 8; step >= 1; step-- {
		tCut := cursorTS - int64(step)*300
		if s := buildSeriesAt(tCut); len(s) > 0 {
			_ = svc.Map(symbol, tCut, legacy, s)
		}
	}
	finalSeries := buildSeriesAt(cursorTS)
	if len(finalSeries) == 0 {
		return types.CycleMap{SchemaVersion: types.CycleMapSchemaVersion, AsOfUnix: cursorTS, Alignment: types.AlignmentNoTrade, Nodes: map[string]types.CycleNode{}}
	}
	return svc.Map(symbol, cursorTS, legacy, finalSeries)
}

func roleForTF(tf string) types.TimeframeRole {
	switch tf {
	case "1d", "4h":
		return types.TimeframeRoleContext
	case "1h", "15m":
		return types.TimeframeRoleSetup
	default:
		return types.TimeframeRoleTrigger
	}
}
