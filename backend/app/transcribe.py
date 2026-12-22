from __future__ import annotations

import json
import logging
import os
import re
import subprocess
from dataclasses import dataclass
from decimal import Decimal
from difflib import SequenceMatcher
from fractions import Fraction
from pathlib import Path
from typing import Callable, Iterator, Optional

from .models import Segment, Word

log = logging.getLogger(__name__)


@dataclass
class ProbeInfo:
    duration: float
    width: int
    height: int
    is_audio_only: bool = False
    has_audio: bool = True
    # Steady frame rate of the video; None when it has none to follow.
    fps: Fraction | None = None


def probe(video: Path) -> ProbeInfo:
    out = subprocess.run(
        [
            "ffprobe",
            "-v", "error",
            "-show_entries", "stream=codec_type,width,height,r_frame_rate,time_base:format=duration",
            "-of", "json",
            str(video),
        ],
        capture_output=True,
        check=True,
        text=True,
    )
    data = json.loads(out.stdout)
    streams = data.get("streams", [])
    fmt = data.get("format", {})
    duration = float(fmt.get("duration", 0.0))
    vid = next((s for s in streams if s.get("codec_type") == "video"), None)
    aud = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if vid is None:
        if aud is None:
            raise RuntimeError(f"no media streams in {video}")
        return ProbeInfo(duration=duration, width=0, height=0, is_audio_only=True, has_audio=True)
    return ProbeInfo(
        duration=duration,
        width=int(vid.get("width", 0)),
        height=int(vid.get("height", 0)),
        is_audio_only=False,
        has_audio=aud is not None,
        fps=_steady_fps(vid),
    )


def _steady_fps(stream: dict) -> Fraction | None:
    """The stream's frame rate when every frame sits exactly on its grid.

    None for rates above 60 (what ffprobe reports for variable frame rate) and
    for containers whose clock cannot express the rate (Matroska's
    milliseconds): an overlay on that grid would land a frame late.
    """
    try:
        fps, tick = Fraction(stream["r_frame_rate"]), Fraction(stream["time_base"])
        if 0 < fps <= 60 and (1 / fps / tick).denominator == 1:
            return fps
    except (KeyError, ValueError, ZeroDivisionError):
        pass
    return None


import threading as _threading

_whisper_models: dict[str, object] = {}
_align_models: dict[str, tuple[object, dict]] = {}
# Guards model loading. Without it, two concurrent _get_fw_model calls both
# miss the cache, both load the same 3 GB blob from disk, and fight for
# CPU / I/O — observed taking 2× longer on parallel uploads.
_whisper_model_lock = _threading.Lock()
_align_model_lock = _threading.Lock()


def _device() -> str:
    return os.environ.get("WHISPER_DEVICE", "cpu")


def _compute() -> str:
    return os.environ.get("WHISPER_COMPUTE", "int8")


def _models_dir() -> str:
    return os.environ.get("MODELS_DIR", "/data/models")


def _skip_align() -> bool:
    return os.environ.get("WHISPERX_SKIP_ALIGN", "0") == "1"


def _get_fw_model(name: Optional[str]):
    from faster_whisper import WhisperModel
    import time as _t

    env_name = os.environ.get("WHISPER_MODEL", "large-v3")
    resolved = name or env_name
    if resolved in _whisper_models:
        log.info("whisper.model_cached name=%s", resolved)
        return _whisper_models[resolved]
    with _whisper_model_lock:
        # Double-check: another thread may have finished loading while we
        # were waiting on the lock.
        if resolved in _whisper_models:
            log.info("whisper.model_cached name=%s (after wait)", resolved)
            return _whisper_models[resolved]
        log.info("whisper.model_loading name=%s device=%s compute=%s", resolved, _device(), _compute())
        t0 = _t.perf_counter()
        m = WhisperModel(
            resolved,
            device=_device(),
            compute_type=_compute(),
            download_root=_models_dir(),
        )
        log.info("whisper.model_loaded name=%s elapsed=%.1fs", resolved, _t.perf_counter() - t0)
        _whisper_models[resolved] = m
        return m


def _get_align_model(language: str):
    import whisperx
    import time as _t

    if language in _align_models:
        log.info("align.model_cached lang=%s", language)
        return _align_models[language]
    with _align_model_lock:
        if language in _align_models:
            log.info("align.model_cached lang=%s (after wait)", language)
            return _align_models[language]
        log.info("align.model_loading lang=%s device=%s", language, _device())
        t0 = _t.perf_counter()
        model, meta = whisperx.load_align_model(
            language_code=language,
            device=_device(),
            model_dir=_models_dir(),
        )
        log.info("align.model_loaded lang=%s elapsed=%.1fs", language, _t.perf_counter() - t0)
        _align_models[language] = (model, meta)
    return model, meta


def _interpolate_word_timings(
    raw_words: list[dict],
    seg_start: float,
    seg_end: float,
) -> list[Word]:
    """Fill in missing start/end via linear interpolation between aligned words.

    whisperX's forced alignment can fail to pin a precise start/end for short
    function words, OOV tokens or noisy spots. The library itself uses
    `interpolate_nans()` for segment ends; we do the same at the word level so
    word/karaoke modes don't drop any words.
    """
    items: list[list] = []
    for w in raw_words:
        txt = str(w.get("word", "")).strip()
        if not txt:
            continue
        s = w.get("start")
        e = w.get("end")
        items.append([
            txt,
            float(s) if s is not None else None,
            float(e) if e is not None else None,
        ])

    n = len(items)
    if n == 0:
        return []

    # If nothing was aligned at all, evenly split the segment.
    if all(it[1] is None for it in items):
        total = max(seg_end - seg_start, 0.01)
        step = total / n
        return [
            Word(start=seg_start + i * step, end=seg_start + (i + 1) * step, text=it[0])
            for i, it in enumerate(items)
        ]

    starts = [it[1] for it in items]
    ends = [it[2] for it in items]

    # Pass 1: fill missing starts via linear interpolation between known anchors.
    i = 0
    while i < n:
        if starts[i] is not None:
            i += 1
            continue
        prev_t = seg_start
        for k in range(i - 1, -1, -1):
            if ends[k] is not None:
                prev_t = ends[k]
                break
            if starts[k] is not None:
                prev_t = starts[k]
                break
        j = i
        while j < n and starts[j] is None:
            j += 1
        next_t = starts[j] if j < n else seg_end
        gap = max(next_t - prev_t, 0.01)
        step = gap / (j - i)
        for k in range(i, j):
            starts[k] = prev_t + (k - i) * step
            if ends[k] is None:
                ends[k] = prev_t + (k - i + 1) * step
        i = j

    # Pass 2: fill missing ends.
    for i in range(n):
        if ends[i] is None:
            ends[i] = starts[i + 1] if i + 1 < n and starts[i + 1] is not None else seg_end

    out: list[Word] = []
    for i, it in enumerate(items):
        s = float(starts[i]) if starts[i] is not None else seg_start
        e = float(ends[i]) if ends[i] is not None else max(s + 0.05, seg_end)
        if e <= s:
            e = s + 0.05
        out.append(Word(start=s, end=e, text=it[0]))
    return out


# Numbers written in digits are read out as words, but the wav2vec2 alignment
# dictionary has letters only: a token like "4,195,835" gets a few frames and
# the seconds it is actually spoken for are left to nobody, so the number and
# the words after it flash by in a fraction of a second. Before alignment each
# number is spelled out the way it is said; after alignment the spoken words
# are folded back into the written token, which keeps the full span.
_NUMBER = re.compile(r"(\d+)(st|nd|rd|th)\b|\d{1,3}(?:,\d{3})+(?!\d)|\d+\.\d+|\d+", re.IGNORECASE)
_NO_SPACES = {"ja", "zh"}


def _say_number(match: re.Match, lang: str) -> str:
    from num2words import num2words
    text = match.group(0)
    if match.group(2):
        return num2words(int(match.group(1)), lang=lang, to="ordinal")
    if "." in text:
        frac = text.split(".", 1)[1]
        trailing = len(frac) - len(frac.rstrip("0"))
        said = num2words(Decimal(text), lang=lang)
        return " ".join([said] + [num2words(0, lang=lang)] * trailing)
    value = int(text.replace(",", ""))
    if "," not in text and len(text) == 4 and 1100 <= value <= 2099:
        try:
            return num2words(value, lang=lang, to="year")
        except Exception:  # noqa: BLE001 - not every language has a year form
            pass
    return num2words(value, lang=lang)


def _spoken_forms(token: str, lang: Optional[str]) -> list[str]:
    """The words a written token is aligned as: itself, or a number spelled out."""
    if not any(c.isdigit() for c in token) or not lang or lang in _NO_SPACES:
        return [token]
    try:
        said = _NUMBER.sub(lambda m: f" {_say_number(m, lang)} ", token)
    except Exception:  # noqa: BLE001 - unsupported language or odd number: align as written
        return [token]
    words = [w for w in re.split(r"[\s,]+", said) if any(c.isalpha() for c in w)]
    return words or [token]


def _synthesize_words(text: str, start: float, end: float) -> list[Word]:
    toks = text.strip().split()
    if not toks:
        return []
    total = max(end - start, 0.01)
    step = total / len(toks)
    return [
        Word(
            start=start + i * step,
            end=start + (i + 1) * step,
            text=w,
        )
        for i, w in enumerate(toks)
    ]


def _raw_transcribe_stream(
    video: Path,
    language: Optional[str],
    model_name: Optional[str],
) -> Iterator[tuple[dict, object]]:
    """Yield (segment_dict, info) tuples from faster-whisper as they arrive."""
    model = _get_fw_model(model_name)
    lang = None if language in (None, "auto") else language
    segments, info = model.transcribe(
        str(video),
        language=lang,
        beam_size=5,
        # Anti-hallucination / anti-cross-lingual-leak: both taken from the
        # whisperX pipeline's defaults. Without condition_on_previous_text=False
        # a mis-detected first segment locks the model into the wrong language
        # for the whole file and it starts "translating" rather than
        # transcribing. VAD filter gives cleaner segment boundaries and avoids
        # the model inventing speech during silence.
        condition_on_previous_text=False,
        vad_filter=True,
    )
    for seg in segments:
        yield (
            {
                "start": float(seg.start),
                "end": float(seg.end),
                "text": seg.text.strip(),
            },
            info,
        )


# Known text: how closely the letters heard must follow the letters written, the
# longest stretch that may differ, and how much speech may lie outside the
# aligned words. Tuned on 244 short English voice-over takes, so that whatever
# is accepted starts and ends where whisper hears it.
_TEXT_MIN_RATIO = 0.8
_TEXT_MAX_RUN = 7
_TEXT_MAX_EDGE_SEC = 0.05
# The whole recording goes through the model in one piece.
_TEXT_MAX_DURATION_SEC = 30.0


def align_known_text(audio_path: Path, text: str, language: Optional[str]) -> Optional[Segment]:
    """Time a text that is known in advance without recognising it first.

    The alignment model alone is an order of magnitude faster than whisper. It
    also tells roughly which letters were said, so a reader who left the text
    is noticed. Returns None then, and whenever the text cannot be aligned: the
    caller transcribes as usual.
    """
    import time as _t

    # A dash or other mark with no word in it rides on the word before it.
    written: list[str] = []
    for tok in text.split():
        if any(c.isalnum() for c in tok) or not written:
            written.append(tok)
        else:
            written[-1] += f" {tok}"
    if not written or _skip_align() or language in (None, "auto") or language in _NO_SPACES:
        return None
    if probe(audio_path).duration > _TEXT_MAX_DURATION_SEC:
        return None
    t0 = _t.perf_counter()
    try:
        import whisperx

        model, meta = _get_align_model(language)
        audio = whisperx.load_audio(str(audio_path))
        heard = _heard_letters(audio, model, meta)
        said = "".join(w for tok in written for w in _spoken_forms(tok, language)).lower()
        # A single token per written word; marks inside it are put back afterwards.
        line = " ".join(tok.split()[0] for tok in written)
        words = _align_one({"start": 0.0, "end": len(audio) / 16000, "text": line}, audio, model, meta, _device())
    except Exception as exc:
        log.warning("align_text.failed err=%s", exc)
        return None
    letters = "".join(c for c in said if c.isalpha() and c in meta["dictionary"])
    if len(words) != len(written) or not _follows_text(letters, heard, words):
        log.info("align_text.rejected heard=%r", "".join(c for c, _ in heard))
        return None
    for w, tok in zip(words, written):
        w.text = tok
    log.info("align_text.done words=%d elapsed=%.1fs", len(words), _t.perf_counter() - t0)
    return Segment(start=words[0].start, end=words[-1].end, text=" ".join(written), words=words)


def _heard_letters(audio, model, meta: dict) -> list[tuple[str, float]]:
    """(letter, time) for the most likely letters in the audio, with no text given."""
    import torch

    wave = torch.from_numpy(audio)[None].to(_device())
    with torch.inference_mode():
        emission = model(wave)[0] if meta["type"] == "torchaudio" else model(wave).logits
    best = emission[0].argmax(-1).tolist()
    chars = {code: char for char, code in meta["dictionary"].items()}
    step = len(audio) / 16000 / max(1, len(best))
    return [
        (chars[code], i * step)
        for i, code in enumerate(best)
        if chars.get(code, "").isalpha() and (i == 0 or best[i - 1] != code)
    ]


def _follows_text(letters: str, heard: list[tuple[str, float]], words: list[Word]) -> bool:
    if not letters or not heard:
        return False
    # Speech before the first or after the last aligned word was not in the text.
    if words[0].start - heard[0][1] > _TEXT_MAX_EDGE_SEC or heard[-1][1] - words[-1].end > _TEXT_MAX_EDGE_SEC:
        return False
    match = SequenceMatcher(None, letters, "".join(c for c, _ in heard), autojunk=False)
    if match.ratio() < _TEXT_MIN_RATIO:
        return False
    # Longest stretch that differs; fewer than three equal letters inside it are chance.
    run = 0
    for tag, i1, i2, j1, j2 in match.get_opcodes():
        if tag != "equal":
            run += max(i2 - i1, j2 - j1)
            if run > _TEXT_MAX_RUN:
                return False
        elif i2 - i1 >= 3:
            run = 0
    return True


ProgressCb = Callable[[str, int], None]
SegmentCb = Callable[[Segment, int, int], None]  # (segment, index, percent)
CancelCheck = Callable[[], bool]


def _align_one(
    raw_seg: dict,
    audio,
    align_model,
    meta,
    device: str,
) -> list[Word]:
    """Run wav2vec2 alignment on a single whisper segment. Returns words[].

    Numbers are aligned as the words they are read as and come back as the
    written token spanning all of them (see `_spoken_forms`).
    """
    written = str(raw_seg.get("text", "")).split()
    spoken = [_spoken_forms(tok, (meta or {}).get("language")) for tok in written]
    if any(forms != [tok] for tok, forms in zip(written, spoken)):
        said = {**raw_seg, "text": " ".join(w for forms in spoken for w in forms)}
        words = _align_words(said, audio, align_model, meta, device)
        if len(words) == sum(len(forms) for forms in spoken):
            out: list[Word] = []
            i = 0
            for tok, forms in zip(written, spoken):
                part = words[i:i + len(forms)]
                i += len(forms)
                out.append(Word(start=part[0].start, end=part[-1].end, text=tok))
            return out
        log.warning("align.numbers_fallback t=%.2f-%.2f words=%d", raw_seg["start"], raw_seg["end"], len(words))
    return _align_words(raw_seg, audio, align_model, meta, device)


def _align_words(
    raw_seg: dict,
    audio,
    align_model,
    meta,
    device: str,
) -> list[Word]:
    import whisperx
    try:
        aligned = whisperx.align(
            [raw_seg],
            align_model,
            meta,
            audio,
            device=device,
            return_char_alignments=False,
        )
    except Exception as exc:  # pragma: no cover
        log.warning("align.segment_failed t=%.2f-%.2f err=%s", raw_seg["start"], raw_seg["end"], exc)
        return _synthesize_words(raw_seg["text"], raw_seg["start"], raw_seg["end"])

    out_segs = aligned.get("segments", [])
    if not out_segs:
        return _synthesize_words(raw_seg["text"], raw_seg["start"], raw_seg["end"])
    # WhisperX splits a segment into sentences; the words of every sentence
    # belong to this segment.
    words: list[Word] = []
    for s in out_segs:
        seg_start = float(s.get("start", raw_seg["start"]))
        seg_end = float(s.get("end", raw_seg["end"]))
        part = _interpolate_word_timings(s.get("words", []) or [], seg_start, seg_end)
        if not part:
            part = _synthesize_words(str(s.get("text", "")), seg_start, seg_end)
        words.extend(part)
    if not words:
        words = _synthesize_words(raw_seg["text"], raw_seg["start"], raw_seg["end"])
    return words


def transcribe_stream(
    video: Path,
    language: Optional[str] = None,
    model_name: Optional[str] = None,
    on_segment: Optional[SegmentCb] = None,
    on_progress: Optional[ProgressCb] = None,
    cancel_check: Optional[CancelCheck] = None,
) -> tuple[list[Segment], Optional[str]]:
    """Streaming pipeline: each whisper segment is per-segment aligned and
    pushed via `on_segment(seg, index, percent)` as soon as its word timings
    are ready. Returns (all_segments, detected_language) when done.

    `cancel_check()` polled between segments; True → stop early.
    """
    import time as _t

    duration = probe(video).duration
    log.info(
        "transcribe_stream.start duration=%.2fs language_hint=%s model=%s",
        duration, language, model_name,
    )

    # Lazy-loaded on first segment; kept across iterations via closure-ish dict
    # (plain vars would reassign but numpy array truthiness confuses naive
    # comparisons, so we use explicit flags).
    audio = None
    align_model = None
    align_meta = None
    align_ready = False
    align_failed = False
    detected_lang: Optional[str] = None
    out: list[Segment] = []
    idx = 0
    t0 = _t.perf_counter()

    want_align = not _skip_align()

    for raw_seg, info in _raw_transcribe_stream(video, language, model_name):
        if cancel_check and cancel_check():
            log.info("transcribe_stream.cancelled after %d segments", len(out))
            return (out, detected_lang)

        # Resolve detected language once (on first segment) so we can load
        # align model lazily.
        if detected_lang is None:
            if language and language != "auto":
                detected_lang = language
            elif info is not None:
                detected_lang = getattr(info, "language", None)
            log.info("transcribe_stream.language detected=%s", detected_lang)

        # Lazy-load audio + align model on first segment.
        if want_align and detected_lang and not align_ready and not align_failed:
            try:
                import whisperx
                audio = whisperx.load_audio(str(video))
                align_model, align_meta = _get_align_model(detected_lang)
                align_ready = True
            except Exception as exc:
                log.warning("align.setup_failed err=%s — falling back to synthesized words", exc)
                align_failed = True

        words: list[Word]
        if align_ready:
            words = _align_one(raw_seg, audio, align_model, align_meta, _device())
        else:
            words = _synthesize_words(raw_seg["text"], raw_seg["start"], raw_seg["end"])

        seg = Segment(
            start=raw_seg["start"],
            end=raw_seg["end"],
            text=raw_seg["text"],
            words=words,
        )
        out.append(seg)
        pct = max(0, min(99, int(raw_seg["end"] / duration * 100))) if duration > 0 else 0
        log.debug("transcribe_stream.segment idx=%d t=%.2f-%.2f words=%d pct=%d",
                  idx, seg.start, seg.end, len(words), pct)
        if on_segment:
            on_segment(seg, idx, pct)
        if on_progress:
            on_progress("transcribe", pct)
        idx += 1

    if on_progress:
        on_progress("transcribe", 100)
    log.info(
        "transcribe_stream.done segments=%d lang=%s elapsed=%.1fs",
        len(out), detected_lang, _t.perf_counter() - t0,
    )
    return (out, detected_lang)


def transcribe(
    video: Path,
    language: Optional[str] = None,
    model_name: Optional[str] = None,
    on_progress: Optional[ProgressCb] = None,
) -> tuple[list[tuple[float, float, str, list[Word]]], Optional[str]]:
    """Transcribe with word-level timings. Returns (segments, detected_language)."""
    import time as _t

    duration = probe(video).duration
    log.info(
        "transcribe.start duration=%.2fs language_hint=%s model_hint=%s",
        duration,
        language,
        model_name,
    )
    raw: list[dict] = []
    info = None
    t_asr = _t.perf_counter()
    for seg, inf in _raw_transcribe_stream(video, language, model_name):
        raw.append(seg)
        info = inf
        log.debug("asr.segment t=%.2f-%.2f text=%r", seg["start"], seg["end"], seg["text"][:80])
        if on_progress and duration > 0:
            pct = max(0, min(99, int(seg["end"] / duration * 100)))
            on_progress("transcribe", pct)
    log.info(
        "asr.done segments=%d elapsed=%.1fs",
        len(raw),
        _t.perf_counter() - t_asr,
    )

    if on_progress:
        on_progress("transcribe", 100)

    detected_lang: Optional[str] = None
    if language and language != "auto":
        detected_lang = language
    elif info is not None:
        detected_lang = getattr(info, "language", None)
    log.info("asr.language detected=%s (user_hint=%s)", detected_lang, language)

    if not raw:
        log.warning("asr.empty no segments produced — returning empty result")
        return ([], detected_lang)

    if _skip_align():
        log.info("align.skipped WHISPERX_SKIP_ALIGN=1 — using synthesized word timings")
        if on_progress:
            on_progress("align", 100)
        return (
            [
                (r["start"], r["end"], r["text"], _synthesize_words(r["text"], r["start"], r["end"]))
                for r in raw
            ],
            detected_lang,
        )
    if not detected_lang:
        log.warning("align.skipped no detected_lang — using synthesized word timings")
        if on_progress:
            on_progress("align", 100)
        return (
            [
                (r["start"], r["end"], r["text"], _synthesize_words(r["text"], r["start"], r["end"]))
                for r in raw
            ],
            detected_lang,
        )

    log.info("align.start lang=%s segments=%d", detected_lang, len(raw))
    if on_progress:
        on_progress("align", 0)
    t_align = _t.perf_counter()

    try:
        import whisperx

        align_model, meta = _get_align_model(detected_lang)
        audio = whisperx.load_audio(str(video))
        aligned = whisperx.align(
            raw,
            align_model,
            meta,
            audio,
            device=_device(),
            return_char_alignments=False,
        )
    except Exception as exc:  # pragma: no cover
        log.warning("align.failed lang=%s err=%s — falling back to synthesized timings", detected_lang, exc)
        if on_progress:
            on_progress("align", 100)
        return (
            [
                (r["start"], r["end"], r["text"], _synthesize_words(r["text"], r["start"], r["end"]))
                for r in raw
            ],
            detected_lang,
        )

    if on_progress:
        on_progress("align", 100)

    out: list[tuple[float, float, str, list[Word]]] = []
    total_words = 0
    skipped_in_align = 0
    for seg in aligned.get("segments", []):
        seg_start = float(seg.get("start", 0.0))
        seg_end = float(seg.get("end", seg_start))
        seg_text = str(seg.get("text", "")).strip()
        raw_words = seg.get("words", []) or []
        skipped_in_align += sum(
            1 for w in raw_words if w.get("start") is None or w.get("end") is None
        )
        words = _interpolate_word_timings(raw_words, seg_start, seg_end)
        if not words:
            words = _synthesize_words(seg_text, seg_start, seg_end)
        total_words += len(words)
        out.append((seg_start, seg_end, seg_text, words))
    if skipped_in_align:
        log.info("align.interpolated %d words had missing timings (filled in)", skipped_in_align)
    log.info(
        "align.done lang=%s segments=%d words=%d elapsed=%.1fs",
        detected_lang,
        len(out),
        total_words,
        _t.perf_counter() - t_align,
    )
    return (out, detected_lang)
