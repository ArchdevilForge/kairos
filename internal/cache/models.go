package cache

// TradeFill mirrors a single perpetual futures execution fill cached in desktop-cache.db.
type TradeFill struct {
	Exchange        string  `json:"exchange"`
	FillID          string  `json:"fill_id"`
	OrderID         string  `json:"order_id"`
	Symbol          string  `json:"symbol"`
	Side            string  `json:"side"`
	PositionSide    string  `json:"position_side"`
	Price           float64 `json:"price"`
	Qty             float64 `json:"qty"`
	QuoteQty        float64 `json:"quote_qty"`
	Commission      float64 `json:"commission"`
	CommissionAsset string  `json:"commission_asset"`
	RealizedPnL     float64 `json:"realized_pnl"`
	TimeMs          int64   `json:"time_ms"`
	TradeID         string  `json:"trade_id"`
}

// SyncedTrade represents a FIFO-aggregated position lifecycle (open or closed)
// keyed by (exchange, symbol, position_side). FundingUSD uses signed cashflow
// convention (negative = paid, positive = received), so
// NetPnL = RealizedPnL - FeeUSD + FundingUSD.
type SyncedTrade struct {
	Exchange       string      `json:"exchange"`
	ID             string      `json:"id"`
	Symbol         string      `json:"symbol"`
	Direction      string      `json:"direction"`
	PositionSide   string      `json:"position_side"`
	MarginMode     string      `json:"margin_mode"`
	Leverage       float64     `json:"leverage"`
	EntryPrice     float64     `json:"entry_price"`
	ExitPrice      float64     `json:"exit_price"`
	Qty            float64     `json:"qty"`
	EntryTimeMs    int64       `json:"entry_time_ms"`
	ExitTimeMs     int64       `json:"exit_time_ms"`
	RealizedPnL    float64     `json:"realized_pnl"`
	FeeUSD         float64     `json:"fee_usd"`
	FundingUSD     float64     `json:"funding_usd"`
	NetPnL         float64     `json:"net_pnl"`
	Margin         float64     `json:"margin"`
	LiqPrice       float64     `json:"liq_price"`
	Status         string      `json:"status"`
	LinkedTicketID string      `json:"linked_ticket_id,omitempty"`
	GateCode       string      `json:"gate_code,omitempty"`
	Fills          []TradeFill `json:"fills,omitempty"`
}

// OpenPosition holds a live perpetual futures position snapshot.
type OpenPosition struct {
	Exchange       string  `json:"exchange"`
	Symbol         string  `json:"symbol"`
	PositionSide   string  `json:"position_side"`
	MarginMode     string  `json:"margin_mode"`
	Leverage       float64 `json:"leverage"`
	Qty            float64 `json:"qty"`
	EntryPrice     float64 `json:"entry_price"`
	MarkPrice      float64 `json:"mark_price"`
	UnrealizedPnL  float64 `json:"unrealized_pnl"`
	LiqPrice       float64 `json:"liq_price"`
	IsolatedWallet float64 `json:"isolated_wallet"`
	StopLoss       float64 `json:"stop_loss"`
	TakeProfit     float64 `json:"take_profit"`
	PositionValue  float64 `json:"position_value"`
	BreakEvenPrice float64 `json:"break_even_price"`
	CurRealisedPnL float64 `json:"cur_realised_pnl"`
	UpdatedAt      int64   `json:"updated_at"`
	LinkedTicketID string  `json:"linked_ticket_id,omitempty"`
}

// ChartDrawingPoint is a single anchor point (time in Unix seconds, price).
type ChartDrawingPoint struct {
	Time  int64   `json:"time"`
	Price float64 `json:"price"`
}

// ChartDrawingStyle holds optional visual customization for a chart drawing.
type ChartDrawingStyle struct {
	Color     string  `json:"color,omitempty"`
	LineWidth float64 `json:"line_width,omitempty"`
	LineStyle string  `json:"line_style,omitempty"` // solid | dashed | dotted
	FillAlpha float64 `json:"fill_alpha,omitempty"`
}

// ChartDrawing is a persistent user chart drawing (hline, ruler, trend, ray, region, fib, long_rr, short_rr).
type ChartDrawing struct {
	ID        int64               `json:"id"`
	Symbol    string              `json:"symbol"`
	Kind      string              `json:"kind"`
	Points    []ChartDrawingPoint `json:"points"`
	Label     string              `json:"label,omitempty"`
	Style     *ChartDrawingStyle  `json:"style,omitempty"`
	Hidden    bool                `json:"hidden,omitempty"`
	Locked    bool                `json:"locked,omitempty"`
	CreatedAt int64               `json:"created_at"`
	UpdatedAt int64               `json:"updated_at"`
}

// ChartDrawingUpdate specifies optional fields to patch on an existing drawing.
type ChartDrawingUpdate struct {
	Points *[]ChartDrawingPoint
	Label  *string
	Style  *ChartDrawingStyle
	Hidden *bool
	Locked *bool
}

// IncomeRecord caches raw perpetual futures income ledger entries (e.g. FUNDING_FEE).
type IncomeRecord struct {
	Exchange   string  `json:"exchange"`
	TranID     string  `json:"tran_id"`
	Symbol     string  `json:"symbol"`
	IncomeType string  `json:"income_type"`
	Income     float64 `json:"income"`
	Asset      string  `json:"asset"`
	TimeMs     int64   `json:"time_ms"`
}
