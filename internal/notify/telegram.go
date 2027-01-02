package notify

import (
	"context"
	"fmt"

	"github.com/ArchdevilForge/kairos/internal/types"
	"github.com/go-telegram/bot"
)

// TelegramClient wraps the go-telegram/bot library for sending HTML-formatted
// market alerts to a configured Telegram chat.
type TelegramClient struct {
	b      *bot.Bot
	chatID int64
}

// NewTelegramClient creates a client.  Returns an error when the token is
// empty or the bot fails to initialise.
func NewTelegramClient(token string, chatID int64) (*TelegramClient, error) {
	if token == "" {
		return nil, fmt.Errorf("TELEGRAM_BOT_TOKEN is required")
	}
	if chatID == 0 {
		return nil, fmt.Errorf("TELEGRAM_CHAT_ID is required")
	}
	b, err := bot.New(token)
	if err != nil {
		return nil, fmt.Errorf("telegram bot init: %w", err)
	}
	return &TelegramClient{b: b, chatID: chatID}, nil
}

// IsConfigured reports whether the client has both a token and chat ID.
func (t *TelegramClient) IsConfigured() bool {
	return t.b != nil && t.chatID != 0
}

// SendText sends an HTML message to the configured chat. The caller context
// bounds the request so pipeline shutdown can cancel in-flight sends.
func (t *TelegramClient) SendText(ctx context.Context, text string) error {
	if !t.IsConfigured() {
		return fmt.Errorf("telegram not configured")
	}
	_, err := t.b.SendMessage(ctx, &bot.SendMessageParams{
		ChatID:    t.chatID,
		Text:      text,
		ParseMode: "HTML",
	})
	return err
}

// SendEvent formats an AlertEvent and sends it.
func (t *TelegramClient) SendEvent(ctx context.Context, event types.AlertEvent) error {
	return t.SendText(ctx, formatEvent(event))
}

// ---------------------------------------------------------------------------
// Formatting helpers — ported from src/kairos/telegram.py
// ---------------------------------------------------------------------------

func formatEvent(event types.AlertEvent) string {
	return renderTelegramHTML(buildAlertDoc(event))
}
