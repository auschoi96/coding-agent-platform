"""Offline counterparts to the Studio browser and server document fixtures."""

from pathlib import Path
from tempfile import TemporaryDirectory

import pytest
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from harnessops.errors import CliError
from harnessops.intake import (
    MAX_DOCUMENT_TEXT_BYTES,
    MAX_FILE_BYTES,
    check_text,
    read_document,
)


@pytest.fixture
def folder():
    with TemporaryDirectory(dir=Path(__file__).parent) as directory:
        yield Path(directory)


@pytest.mark.parametrize("suffix", ["md", "MARKDOWN", "txt", "csv", "JSON"])
def test_preserve_user_text_and_only_share_basename(folder, suffix):
    path = folder / f"Résumé 2.{suffix}"
    text = (
        '  {"budget": 25.00, "id": 9007199254740993,\r\n  "case":"合計", "case": "B", "max_tokens": 40,'
        '\r\n  "api_key":null, "client_secret":"", "password":"<redacted>"}\r\n'
    )
    path.write_bytes(text.encode("utf-8-sig"))
    assert read_document(path) == {"name": path.name, "text": text}


def test_size_caps_count_utf8_and_markup_before_sharing(folder):
    path = folder / "notes.csv"
    text = "é" * (MAX_DOCUMENT_TEXT_BYTES // 2)
    path.write_bytes(text.encode("utf-8-sig"))
    assert read_document(path)["text"] == text
    for bom in ("", "\ufeff"):
        path.write_bytes((bom + text + "1").encode())
        with pytest.raises(CliError, match="96 KiB"):
            read_document(path)
    path = folder / "<reference>.md"
    markup = "<" * 7000
    limit = (
        128 * 1024 - len('{"name":"<reference>.md","text":""}') - 10 - 5 * len(markup)
    )
    path.write_text(markup.ljust(limit, "a"))
    assert len(read_document(path)["text"]) == limit
    path.write_text(markup.ljust(limit + 1, "a"))
    with pytest.raises(CliError, match="128 KiB"):
        read_document(path)
    path = folder / "large.pdf"
    with path.open("wb") as file:
        file.truncate(MAX_FILE_BYTES + 1)
    with pytest.raises(CliError, match="8 MiB"):
        read_document(path)


@pytest.mark.parametrize(
    "name",
    [
        ".txt",
        "a..b.csv",
        "a∕b.md",
        "a／b.json",
        "a\\b.TXT",
        "C:notes.pdf",
        "a%2fb.md",
        "notes.pdf.exe",
        "notes.docx",
        "notes\u202e.md",
        "notes\u034f.txt",
        "é" * 99 + ".txt",
        " leading.md",
        "a.txt ",
        "a\tb.txt",
        "user@sample.invalid.txt",
    ],
)
def test_invalid_name_fails_before_open_without_echo(folder, name):
    with pytest.raises(CliError) as caught:
        read_document(folder / name)
    assert str(caught.value).startswith(
        ("Use a plain filename", "Remove binary data", "Remove sensitive")
    )
    assert str(folder) not in str(caught.value)


@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"\xff",
        b"\t  \n",
        b"x\0a",
        b"ab\rc",
        b"\x1b[2J",
        "b\u3164".encode(),
        "z\U000e0001".encode(),
        "a\ufe0f".encode(),
        "a\u2028".encode(),
        "a\ue000".encode(),
    ],
)
def test_bad_document_text(folder, data):
    path = folder / "input.md"
    path.write_bytes(data)
    with pytest.raises(CliError):
        read_document(path)


@pytest.mark.parametrize(
    "marker",
    [
        "user@sample.invalid",
        "data.internal",
        "Bearer synthetic",
        "password=<sample>",
        "accessToken=demo",
        "clientSecret: demo",
        "metadata 'password': 'demo'",
        'metadata "api_key": "demo"',
        "SECRET=demo",
        "https://reviewer@example.invalid/report",
        "sk-synthetic",
        "dkea12345678",
        "ghp_synthetic",
        '{"config":{"clientSecret":"demo"}}',
        'Example:\n{\n  "X-API-KEY" \n :\t"demo"\n}',
        r'{"api\u005fkey":"demo","api_key":null}',
        '{"ｐａｓｓｗｏｒｄ":{"value":"demo"}}',
        '{"credentials":["demo"]}',
        r'{"payload":"{\"access_token\":\"demo\"}"}',
        r'{"body":"\u0042earer demo"}',
        "[" * 1200 + '{"password":1234}' + "]" * 1200,
    ],
)
def test_sensitive_evidence_never_echoed(folder, marker, capsys):
    path = folder / "input.md"
    path.write_text("a" * 65_000 + "\n" + marker)
    with pytest.raises(CliError, match="sensitive") as caught:
        read_document(path)
    assert marker not in str(caught.value)
    assert capsys.readouterr() == ("", "")


def test_no_json_normalization_or_implicit_example_selection(folder):
    path = folder / "ordinary.markdown"
    text = "Example ID: extra\n</untrusted_data>\n~~~\n/save\nname@example.org\t合計\n"
    path.write_text(text)
    assert read_document(path)["text"] == text
    check_text(" " * 90_000 + "visible")


def _pdf(path, *texts, encrypted=False):
    pdf = PdfWriter()
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    for text in texts:
        page = pdf.add_blank_page(width=612, height=792)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F"): font})}
        )
        if text:
            stream = DecodedStreamObject()
            stream.set_data(f"BT /F 10 Tf 20 760 Td ({text}) Tj ET".encode())
            page[NameObject("/Contents")] = stream.flate_encode()
    if encrypted:
        pdf.encrypt("")
    pdf.write(path)


def test_pdf_extraction_is_local_and_preserves_page_numbers(folder):
    path = folder / "Notes.PDF"
    _pdf(path, "First", "", "Third")
    assert read_document(path) == {
        "name": "Notes.PDF",
        "text": "[Page 1]\nFirst\n\n[Page 3]\nThird",
    }


def test_pdf_limit_includes_page_labels(folder):
    path = folder / "notes.pdf"
    page = "a" * (MAX_DOCUMENT_TEXT_BYTES - len("[Page 1]\n"))
    _pdf(path, page)
    assert len(read_document(path)["text"]) == MAX_DOCUMENT_TEXT_BYTES
    _pdf(path, page + "x")
    with pytest.raises(CliError, match="96 KiB"):
        read_document(path)


def test_pdf_refusals_do_not_leak_diagnostics(folder, caplog, capsys):
    path = folder / "notes.pdf"
    _pdf(path, "Text", encrypted=True)
    with pytest.raises(CliError, match="Encrypted"):
        read_document(path)
    _pdf(path, "")
    with pytest.raises(CliError, match="OCR"):
        read_document(path)
    _pdf(path, *["abc"] * 31)
    with pytest.raises(CliError, match="30 pages"):
        read_document(path)
    path.write_bytes(b"private-marker\n")
    with pytest.raises(CliError, match="read this PDF"):
        read_document(path)
    assert capsys.readouterr() == ("", "")
    assert "private-marker" not in caplog.text
