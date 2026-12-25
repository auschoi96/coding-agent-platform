"""Local Studio evidence. Only the reviewed label and extracted text can leave the client."""

import io
import json
import logging
import os
import re
import stat
import unicodedata
import warnings
from pathlib import Path

from .errors import CliError

MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_DOCUMENT_PAGES = 30
MAX_DOCUMENT_TEXT_BYTES = 96 * 1024
MAX_DOCUMENT_BODY_BYTES = 128 * 1024
MAX_TEXT_BYTES = 48 * 1024
MAX_CHAT_MESSAGE_BYTES = 8 * 1024

_TOO_LONG = (
    "Use a shorter excerpt. The limit is 96 KiB of UTF-8 text including page labels."
)
_NAME = "Use a plain filename of at most 200 UTF-8 bytes ending in .md, .markdown, .txt, .csv, .json or .pdf."
_UNSAFE = "Remove sensitive details such as credentials, private addresses and internal hosts before sharing."
_UNICODE = "Remove binary data, control characters and invisible or invalid Unicode."
_ENCRYPTED = "Encrypted PDFs are unsupported. Use an unencrypted copy you can share."

# shared/change-types.ts also pins ignorable characters outside Python's Cf category.
_INVISIBLE = re.compile(
    r"[\u034f\u0890\u0891\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2060-\u206f\u3164"
    r"\ufe00-\ufe0f\uffa0\ufff0-\ufffb\U00013430-\U0001343f\U000e0000-\U000e0fff]"
)
_SECRET = re.compile(
    r"\b(?:(?:dapi|dkea|dose)[a-z0-9_-]{6,}|sk-[a-z0-9_-]{8,}|(?:akia|asia)[a-z0-9]{12,}|"
    r"(?:gh[pousr]_|github_pat_|xox[a-z]-)[a-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\.?[\w-]*|"
    r"bearer\s+\S+)|(?:\b|_)(?:(?:(?:access|refresh|confirm|session)[_-]?)?token|(?:client[_-]?)?secret|"
    r"(?:api|access|private|signing|auth)[_-]?key|"
    r"password|passwd|passphrase|pwd|authorization|cookie|credentials?)\b'?\s*[=:]|"
    r"-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----|"
    r"://[^\s/]+@|"
    r"@(?!example\.(?:com|org|net|invalid)\b)[a-z0-9.-]+\.[a-z]{2,}\b|"
    r"\.(?:corp|internal)\b",
    re.ASCII | re.IGNORECASE,
)
_KEY = re.compile(
    r"secret|token|password|passwd|passphrase|api_?key|access_key|private_key|signing_key|auth_key|"
    r"authorization|authentication|cookie|credential|bearer|header|(?:^|_)(?:auth|pw|pwd|jwt)(?:$|_)"
)
_JSON_STRING = re.compile(
    r'(?:^[ \t]*|[\[{:,][ \t]*|(?<=[ \t]))("(?:[^"\\\r\n]|\\.)*")', re.MULTILINE
)
_COLON = re.compile(r"\s*:\s*")
_EMPTY = re.compile(
    r'(?:null|""|"<redacted>"|"\[REDACTED\]"|\{\s*\}|\[\s*\])(?=\s*[,}]|$)'
)
_NUMBER = re.compile(r"-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s*[,}])")


def _sensitive_field(text: str) -> bool:
    # Inspect JSON strings even in prose, including duplicate keys and escaped
    # embedded records. Never parse/re-serialize the user's document as an object.
    pending = [text]
    while pending:
        source = pending.pop()
        for match in _JSON_STRING.finditer(source):
            member = _COLON.match(source, match.end())
            if not member and "\\" not in match[1]:
                continue
            try:
                decoded = unicodedata.normalize("NFKC", json.loads(match[1]))
            except ValueError:
                if member:
                    return True
                continue
            if _SECRET.search(decoded):
                return True
            if '"' in decoded and ":" in decoded:
                pending.append(decoded)
            if not member or _EMPTY.match(source, member.end()):
                continue
            key = re.sub(
                r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", decoded
            )
            key = re.sub(r"[-\s]+", "_", key.strip()).lower()
            if key in {
                "tokens",
                "max_tokens",
                "max_output_tokens",
                "max_input_tokens",
            } and _NUMBER.match(source, member.end()):
                continue
            if _KEY.search(key):
                return True
    return False


def check_text(text: str) -> None:
    """Preflight before local display or sending. Workspace restrictions still apply on the server."""
    if not isinstance(text, str) or not text.strip():
        raise CliError("Include readable, nonempty text.")
    if (
        re.search(r"\r(?!\n)", text)
        or _INVISIBLE.search(text)
        or any(
            c not in "\t\r\n"
            and unicodedata.category(c) in {"Cc", "Cf", "Cs", "Co", "Zl", "Zp"}
            for c in text
        )
    ):
        raise CliError(_UNICODE)
    for value in {text, unicodedata.normalize("NFKC", text)}:
        if _SECRET.search(value) or _sensitive_field(value):
            raise CliError(_UNSAFE)


def body_bytes(record: dict) -> int:
    """Size after Studio's untrusted-data escaping in shared/study-document.ts."""
    body = json.dumps(
        record, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    )
    return len(body.encode()) + 5 * sum(body.count(ch) for ch in "<>&`~")


def _pdf_text(data: bytes) -> str:
    try:
        from pypdf import PdfReader
        from pypdf.errors import FileNotDecryptedError, WrongPasswordError
    except ImportError:
        raise CliError(
            "PDF support is unavailable. Export the selectable text as UTF-8."
        ) from None

    # Parser diagnostics can quote the original bytes. Keep all errors local and static.
    logger = logging.getLogger("pypdf")
    level = logger.level
    try:
        logger.setLevel(logging.CRITICAL + 1)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            pdf = PdfReader(io.BytesIO(data), strict=True)
            if pdf.is_encrypted:
                raise CliError(_ENCRYPTED)
            if len(pdf.pages) > MAX_DOCUMENT_PAGES:
                raise CliError("Choose a PDF with at most 30 pages.")
            parts = []
            size = 0
            for index, page in enumerate(pdf.pages, 1):
                text = page.extract_text().rstrip("\n")
                if text.strip():
                    part = f"[Page {index}]\n{text}"
                    size += len(part.encode()) + (2 if parts else 0)
                    if size > MAX_DOCUMENT_TEXT_BYTES:
                        raise CliError(_TOO_LONG)
                    parts.append(part)
            if not parts:
                raise CliError(
                    "No selectable PDF text found. Scans need OCR before attaching."
                )
            return "\n\n".join(parts)
    except CliError:
        raise
    except (FileNotDecryptedError, WrongPasswordError):
        raise CliError(_ENCRYPTED) from None
    except Exception:
        raise CliError(
            "Unable to read this PDF. Export it again or attach UTF-8 text."
        ) from None
    finally:
        logger.setLevel(level)


def read_document(path: str | Path) -> dict:
    """Read once into memory so the consent and chat use exactly the same bytes."""
    source = Path(path)
    name = source.name
    label = unicodedata.normalize("NFKC", name)
    suffix = source.suffix.lower()
    if (
        suffix not in {".md", ".markdown", ".txt", ".csv", ".json", ".pdf"}
        or label.strip() != label
        or label.startswith(".")
        or ".." in label
        or re.search(
            r"[/\\:\t\r\n\u2044\u2215\u29f8\ud800-\udfff]|%[a-fA-F0-9]{2}", label
        )
        or len(name.encode()) > 200
    ):
        raise CliError(_NAME)
    check_text(name)
    limit = (
        MAX_FILE_BYTES if suffix == ".pdf" else MAX_DOCUMENT_TEXT_BYTES + 3
    )  # leading UTF-8 BOM
    try:
        flags = (
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        )
        with os.fdopen(os.open(source, flags), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise CliError("Choose a regular local file.")
            if info.st_size > MAX_FILE_BYTES:
                raise CliError("Choose a file of 8 MiB or less.")
            if info.st_size > limit:
                raise CliError(_TOO_LONG)
            data = stream.read(limit + 1)
            if len(data) != info.st_size:
                raise CliError(
                    "The document changed while reading it. Select it again."
                )
    except (OSError, ValueError):
        raise CliError(
            "Unable to open the document. Check the local file and permissions."
        ) from None
    try:
        text = _pdf_text(data) if suffix == ".pdf" else data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise CliError(
            "Unable to read this document as UTF-8. Export it again."
        ) from None
    if len(text.encode()) > MAX_DOCUMENT_TEXT_BYTES:
        raise CliError(_TOO_LONG)
    check_text(text)
    doc = {"name": name, "text": text}
    if body_bytes(doc) > MAX_DOCUMENT_BODY_BYTES:
        raise CliError(
            "The escaped document exceeds 128 KiB. Choose an excerpt with less markup."
        )
    return doc
