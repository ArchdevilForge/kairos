from __future__ import annotations

import json
from pathlib import Path

import duckdb
import pytest

import research


def _write_jsonl(path: Path, rows: list[dict[str, object]]) -> None:
    path.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n",
        encoding="utf-8",
    )


def test_paths_handles_directory_file_and_missing(tmp_path: Path) -> None:
    ev_dir = tmp_path / "events"
    ev_dir.mkdir()
    b = ev_dir / "b.jsonl"
    a = ev_dir / "a.jsonl"
    b.write_text("{}\n", encoding="utf-8")
    a.write_text("{}\n", encoding="utf-8")
    (ev_dir / "ignore.txt").write_text("x\n", encoding="utf-8")

    journal = tmp_path / "journal.jsonl"
    journal.write_text("{}\n", encoding="utf-8")

    ev_files, jf = research._paths(ev_dir, journal)
    assert ev_files == [a, b]
    assert jf == journal

    ev_files_single, jf_missing = research._paths(a, tmp_path / "missing.jsonl")
    assert ev_files_single == [a]
    assert jf_missing is None

    ev_files_none, jf_none = research._paths(None, None)
    assert ev_files_none == []
    assert jf_none is None


def test_load_report_and_sql_end_to_end(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ev_dir = tmp_path / "events"
    ev_dir.mkdir()
    _write_jsonl(
        ev_dir / "2026-01-01.jsonl",
        [
            {
                "ts": "2026-01-01T00:00:00Z",
                "floor": "L1",
                "event_type": "launch_confirmed",
                "symbol": "BTC/USDT:USDT",
                "severity": "high",
            },
            {
                "ts": "2026-01-01T00:05:00Z",
                "floor": "L1",
                "event_type": "oi_surge",
                "symbol": "ETH/USDT:USDT",
                "severity": "medium",
            },
        ],
    )
    journal = tmp_path / "trading-journal.jsonl"
    _write_jsonl(
        journal,
        [
            {
                "id": "tkt-1",
                "at": "2026-01-01T00:10:00Z",
                "kind": "ticket",
                "payload": {"symbol": "BTC/USDT:USDT", "direction": "long"},
            },
            {
                "id": "tkt-1",
                "at": "2026-01-01T00:11:00Z",
                "kind": "decision",
                "payload": {"action": "accepted"},
            },
        ],
    )
    db = tmp_path / "research.duckdb"

    research.load(ev_dir, journal, db)
    out = capsys.readouterr().out
    assert "events: 2 行 (1 文件)" in out
    assert "journal_raw: 2 行" in out
    assert f"db: {db}" in out

    research.report(db)
    rep_out = capsys.readouterr().out
    assert "=== events_by_floor ===" in rep_out
    assert "launch_confirmed" in rep_out
    assert "=== launch_events ===" in rep_out
    assert "BTC/USDT:USDT" in rep_out
    assert "=== journal_by_kind ===" in rep_out
    assert "=== tickets ===" in rep_out
    assert "tkt-1" in rep_out
    assert "ERR:" not in rep_out

    research.report(db, which="tickets")
    single_out = capsys.readouterr().out
    assert "=== tickets ===" in single_out
    assert "=== events_by_floor ===" not in single_out

    research.sql(db, "SELECT count(*) FROM events")
    sql_out = capsys.readouterr().out
    assert "(2,)" in sql_out


def test_report_handles_missing_views_and_unknown_name(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    db = tmp_path / "empty.duckdb"
    research.load(None, None, db)
    capsys.readouterr()

    research.report(db)
    out = capsys.readouterr().out
    assert "=== events_by_floor ===" in out
    assert "=== journal_by_kind ===" in out
    assert out.count("  ERR:") == len(research.REPORTS)

    research.report(db, which="nonexistent_report")
    unknown_out = capsys.readouterr().out
    assert "未知报告: nonexistent_report" in unknown_out


def test_sql_raises_duckdb_error_on_invalid_query(tmp_path: Path) -> None:
    db = tmp_path / "empty.duckdb"
    research.load(None, None, db)
    with pytest.raises(duckdb.Error):
        research.sql(db, "SELECT * FROM does_not_exist")


def test_main_cli_load_report_sql_and_notice_eval(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ev_file = tmp_path / "events.jsonl"
    _write_jsonl(
        ev_file,
        [
            {
                "ts": "2026-01-01T00:00:00Z",
                "floor": "L2",
                "event_type": "launch_fading",
                "symbol": "SOL/USDT:USDT",
                "severity": "low",
            }
        ],
    )
    db = tmp_path / "cli.duckdb"

    assert research.main(["load", "--events", str(ev_file), "--db", str(db)]) == 0
    assert "events: 1 行 (1 文件)" in capsys.readouterr().out

    assert research.main(["report", "--db", str(db), "--which", "events_by_floor"]) == 0
    assert "launch_fading" in capsys.readouterr().out

    assert research.main(["sql", "--db", str(db), "SELECT symbol FROM events"]) == 0
    assert "SOL/USDT:USDT" in capsys.readouterr().out

    md_out = tmp_path / "out" / "notice-eval.md"
    rc = research.main(
        [
            "notice-eval",
            "--notice-journal",
            str(tmp_path / "missing-notice.jsonl"),
            "--trading-journal",
            str(tmp_path / "missing-trading.jsonl"),
            "--out",
            str(md_out),
        ]
    )
    assert rc == 0
    assert md_out.is_file()
    assert "样本不足" in md_out.read_text(encoding="utf-8")
