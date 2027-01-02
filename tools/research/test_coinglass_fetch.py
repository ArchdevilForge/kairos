from __future__ import annotations

import importlib.util
import json
import sys
import types
from pathlib import Path
from typing import Any

import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[2] / "scripts" / "coinglass_fetch.py"


def _load_module() -> types.ModuleType:
    spec = importlib.util.spec_from_file_location("coinglass_fetch", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


coinglass_fetch = _load_module()


def test_parse_params_valid_cases() -> None:
    assert coinglass_fetch._parse_params("") == {}
    assert coinglass_fetch._parse_params("   ") == {}
    assert coinglass_fetch._parse_params("symbol=BTC,interval=1h") == {
        "symbol": "BTC",
        "interval": "1h",
    }
    assert coinglass_fetch._parse_params(" key = a=b , , foo = bar ") == {
        "key": "a=b",
        "foo": "bar",
    }


def test_parse_params_invalid_exits_2_with_stderr(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as exc:
        coinglass_fetch._parse_params("symbol=BTC,badpair")

    assert exc.value.code == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "invalid param pair: badpair" in captured.err
    assert "(" not in captured.err


def test_decrypt_root_from_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    custom = tmp_path / "custom-decrypt"
    custom.mkdir()
    monkeypatch.setenv("KAIROS_COINGLASS_DECRYPT", str(custom))

    assert coinglass_fetch._decrypt_root() == custom.resolve()


def test_decrypt_root_from_sibling_checkout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("KAIROS_COINGLASS_DECRYPT", raising=False)
    fake_script = tmp_path / "kairos" / "scripts" / "coinglass_fetch.py"
    fake_script.parent.mkdir(parents=True)
    fake_script.write_text("", encoding="utf-8")

    sibling = tmp_path / "coinglass-decrypt"
    sibling.mkdir()
    (sibling / "decrypt.py").write_text("", encoding="utf-8")

    monkeypatch.setattr(coinglass_fetch, "__file__", str(fake_script))
    assert coinglass_fetch._decrypt_root() == sibling.resolve()


def test_decrypt_root_missing_exits_2_with_stderr(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("KAIROS_COINGLASS_DECRYPT", raising=False)
    fake_script = tmp_path / "kairos" / "scripts" / "coinglass_fetch.py"
    fake_script.parent.mkdir(parents=True)
    fake_script.write_text("", encoding="utf-8")
    monkeypatch.setattr(coinglass_fetch, "__file__", str(fake_script))

    with pytest.raises(SystemExit) as exc:
        coinglass_fetch._decrypt_root()

    assert exc.value.code == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "coinglass-decrypt not found" in captured.err
    assert "(" not in captured.err


def test_load_fetch_and_decrypt_imports_from_decrypt_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    decrypt_dir = tmp_path / "mock-decrypt"
    decrypt_dir.mkdir()
    (decrypt_dir / "decrypt.py").write_text(
        "def fetch_and_decrypt(url, params, timeout=30):\n"
        "    return {'url': url, 'params': params, 'timeout': timeout}\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("KAIROS_COINGLASS_DECRYPT", str(decrypt_dir))
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.delitem(sys.modules, "decrypt", raising=False)

    fn = coinglass_fetch._load_fetch_and_decrypt()
    assert callable(fn)
    assert fn("https://example.com", {"a": "1"}, timeout=10) == {
        "url": "https://example.com",
        "params": {"a": "1"},
        "timeout": 10,
    }


def test_main_prints_json_for_relative_and_full_url(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[tuple[str, dict[str, str] | None, int]] = []

    def fake_fetch(
        url: str, params: dict[str, str] | None, *, timeout: int
    ) -> dict[str, Any]:
        calls.append((url, params, timeout))
        return {"code": "0", "data": {"ok": True}}

    monkeypatch.setattr(coinglass_fetch, "_load_fetch_and_decrypt", lambda: fake_fetch)

    monkeypatch.setattr(
        sys,
        "argv",
        [
            "coinglass_fetch.py",
            "--path",
            "/api/futures/openInterest/chart",
            "--params",
            "symbol=BTC,interval=1h",
            "--timeout",
            "15",
        ],
    )
    coinglass_fetch.main()
    assert json.loads(capsys.readouterr().out) == {"code": "0", "data": {"ok": True}}
    assert calls[-1] == (
        "https://capi.coinglass.com/api/futures/openInterest/chart",
        {"symbol": "BTC", "interval": "1h"},
        15,
    )

    monkeypatch.setattr(
        sys,
        "argv",
        ["coinglass_fetch.py", "--path", "https://capi.coinglass.com/custom"],
    )
    coinglass_fetch.main()
    assert json.loads(capsys.readouterr().out) == {"code": "0", "data": {"ok": True}}
    assert calls[-1] == ("https://capi.coinglass.com/custom", None, 30)
