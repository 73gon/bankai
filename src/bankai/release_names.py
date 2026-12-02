"""What a release's name -- or its description, or a track's tag -- says, in one place.

Every review, the pipeline, the anime filing and the track checks read names the same way; the rules
were written again in each (an SxxEyy pattern three times, the German language tags five), and one
corrected was not the others. Polish them here.

- ``SEASON_EPISODE``: "S04E29", "S01.E03", "S2 E5" -- a season and the episode within it.
- German as a language: ``GERMAN_CODES`` (a track's tag, whole words of a title or a file's qualifier --
  never a substring: "Audio Description" holds "de", docs/agents/dub-pipeline.md, 11), ``is_german`` / ``names_german``.
- German audio in a release's name: ``german_audio_named`` ("German DL", "German Dub", "GerDub",
  "Deutsch" -- never "German Subbed" or "GerSub" alone), ``mentions_german`` (German named at all).
- German audio in a description: ``audio_languages`` (a MediaInfo's audio tracks, short and full form),
  ``german_in_description`` (that, a "German Dub" phrase, or an "Audio: Japanese, German" line).

Which anime a release is -- its title, season and episode against AniList -- is ``web.anime``'s
``release_readings`` and ``anilist_match``: the one matcher every anime page and pass uses.
"""

from __future__ import annotations

import html
import re

# ---- seasons and episodes ---------------------------------------------------------------------------

SEASON_EPISODE = re.compile(r"(?<![A-Za-z0-9])S(?P<season>\d{1,2})[._ -]?E(?P<episode>\d{1,4})(?:v\d+)?(?!\d)", re.I)


# ---- German, as a language ----------------------------------------------------------------------------

# A track's language tag, or a whole word of a title or a file's qualifier, that is German.
GERMAN_CODES = frozenset({"ger", "deu", "de", "german", "deutsch"})


def names_german(text: str | None) -> bool:
    """Whether German is one of a text's whole words ("German", "de" in "<stem>.de.ass") -- never a
    substring: "Audio Description" and "Extended" hold "de"."""
    return bool(text) and not GERMAN_CODES.isdisjoint(re.findall(r"[a-z]+", str(text).casefold()))


def is_german(lang: str | None, title: str | None) -> bool:
    """A track that is German: its language tag exactly, else a whole word of its title."""
    if lang and lang.casefold() in GERMAN_CODES:
        return True
    return names_german(title)


# ---- German audio in a release's name ----------------------------------------------------------------

# "GerDub" (one word, the anime groups' way): German audio as plainly as "German Dub".
_GERMAN_AUDIO_WORDS = {"german", "deutsch", "ger", "gerdub", "gerdubbed"}
# Words that make "German" mean subtitles only: "German.Subbed", "GerSub", "German Subs".
_SUBTITLE_ONLY_WORDS = {"subbed", "gersub", "gersubbed", "subs", "sub", "subtitles", "untertitel", "omu"}
# A name that names German at all (audio or subtitles): worth reading its description.
_MENTIONS_GERMAN = re.compile(r"\b(?:ger(?:man)?|deu(?:tsch)?)\b|gersub|gerdub", re.I)


def german_audio_named(title: str) -> bool:
    """Whether a release's name says it carries German audio, not German subtitles alone.

    "Title.2019.German.DL.1080p.BluRay.x264" (German and the original), "Title 2019 German AC3",
    "Title.German.Dubbed", "Show S01 GerDub": yes; "Title.2019.German.Subbed" or "...GerSub...": no --
    unless it says DL or Dubbed as well. The file's own audio tracks are checked after the download.
    """
    words = re.findall(r"[a-z]+", title.casefold())
    if not _GERMAN_AUDIO_WORDS & set(words):
        return False
    if _SUBTITLE_ONLY_WORDS & set(words):
        # "WEB-DL" is the source, not German DL: "... AMZN WEB-DL ... German Sub" carries no German audio.
        said = {word for at, word in enumerate(words) if not (word == "dl" and at and words[at - 1] == "web")}
        return bool({"dl", "dubbed", "dual", "dub", "gerdub", "gerdubbed"} & said)
    return True


def mentions_german(title: str) -> bool:
    """A name that names German at all ("[GerSub]" too): its description may say what the name does not."""
    return bool(_MENTIONS_GERMAN.search(title))


# ---- German audio in a description ---------------------------------------------------------------------

# MediaInfo's short form: "Audio #2: German / E-AC-3 / 5.1" (kickasstorrents, as HTML).
_MEDIAINFO_AUDIO = re.compile(r"Audio(?:\s*#\s*\d+)?\s*:\s*(?:</strong>)?\s*(?:<[^>]+>\s*)*([A-Za-z][A-Za-z ()-]{1,40}?)\s*/", re.I)
# Its full form: an "Audio #2" section and its "Language : German" line.
_MEDIAINFO_SECTION = re.compile(r"^\s*(General|Video|Audio|Text|Menu|Image|Chapters?)\b(?:\s*#\s*\d+)?\s*$", re.I | re.M)
_MEDIAINFO_LANGUAGE = re.compile(r"^\s*Language\s*:\s*([A-Za-z][A-Za-z ()-]{1,40})\s*$", re.I | re.M)
# MediaInfo's own key-value lines ("Language     : German"): their section says what they are.
_MEDIAINFO_LINE = re.compile(r"^\s*(?:language|sprache)\s+:", re.I)
# Where a description names audio languages, and where that part ends (the subtitles named after it).
_AUDIO_WORD = re.compile(r"\b(?:audio|tonspur(?:en)?|sprachen?|languages|dub(?:bing)?)\b", re.I)
_SUBTITLE_WORD = re.compile(r"\b(?:sub(?:s|titles?)?|untertitel|ut)\b", re.I)
# "German subtitles", "German subs", "Deutsch UT": German named as the subtitles, not the audio.
_AS_SUBTITLES = re.compile(r"\W{0,3}(?:sub(?:s|titles?|bed)?|untertitel|ut)\b", re.I)
_GERMAN_WORD = re.compile(r"\b(?:german|deutsch|ger|deu)\b", re.I)
_GERMAN_DUB_WORDS = re.compile(
    r"\b(?:german|deutsch(?:e|er)?)[\s._-]*(?:dub(?:bed)?|synchro(?:nisation|nfassung)?|tonspur|audio|fassung)\b"
    r"|\bdual[\s._-]*audio\b[^\n]{0,40}\b(?:german|deutsch)\b",
    re.I,
)


def audio_languages(page: str) -> list[str]:
    """The audio tracks' languages a description's MediaInfo names, in order: the short form
    ("Audio #2: German / E-AC-3 / ...", kickass's) and the full one (an "Audio #2" section
    with a "Language : German" line, as pasted as text on The Pirate Bay)."""
    found: list[str] = []

    def add(raw: str) -> None:
        language = re.sub(r"\s*\(.*\)$", "", raw).strip().title()
        if language and language not in found:
            found.append(language)

    for match in _MEDIAINFO_AUDIO.finditer(page):
        add(match.group(1))
    text = html.unescape(re.sub(r"<br\s*/?>", "\n", page))
    sections = list(_MEDIAINFO_SECTION.finditer(text))
    for index, section in enumerate(sections):
        if section.group(1).casefold() != "audio":
            continue
        end = sections[index + 1].start() if index + 1 < len(sections) else len(text)
        language = _MEDIAINFO_LANGUAGE.search(text, section.end(), end)
        if language:
            add(language.group(1))
    return found


def german_in_description(text: str) -> bool:
    """Whether a description says the release has German audio: a MediaInfo audio track in German, a
    "German Dub" / "German audio" phrase, or a line naming audio languages with German among them
    before it names the subtitles ("Audio: Japanese, German | Subtitles: English" -- not "Audio:
    Japanese | Subtitles: German", nor "Japanese audio, German subtitles")."""
    if not text:
        return False
    if "German" in audio_languages(text):
        return True
    if _GERMAN_DUB_WORDS.search(text):
        return True
    for line in text.splitlines():
        if _MEDIAINFO_LINE.match(line):
            continue
        for found in _AUDIO_WORD.finditer(line):
            rest = line[found.end():]
            stop = _SUBTITLE_WORD.search(rest)
            end = stop.start() if stop else len(rest)
            for german in _GERMAN_WORD.finditer(rest, 0, end):
                # Read on past the cut: "German subtitles" names the subtitles.
                if not _AS_SUBTITLES.match(rest, german.end()):
                    return True
    return False


__all__ = [
    "GERMAN_CODES",
    "SEASON_EPISODE",
    "audio_languages",
    "german_audio_named",
    "german_in_description",
    "is_german",
    "mentions_german",
    "names_german",
]
