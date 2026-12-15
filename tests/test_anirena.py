"""AniRena's listing page read (web.anirena), and the filters' "!" terms (anime.terms_match)."""

from __future__ import annotations

from bankai.web import anirena
from bankai.web.anime import split_filter_terms, terms_match

ROW = """
<tr data-torrent-id="019d5ddc-59e6-7f30-a577-d1cd1826f3ca" data-created-ts="1">
  <td class="col-cat" title="Anime / Subtitle(s) and/or Audio(s)"></td>
  <td class="col-name"><div class="tl-name-wrap">
    <a href="https://erai-raws.anirena.com" class="tl-group" target="_blank">[Erai-raws]</a>
    <a href="/torrent/019d5ddc-59e6-7f30-a577-d1cd1826f3ca" class="tl-torrent-name tl-td-trigger"
       data-torrent-id="019d5ddc-59e6-7f30-a577-d1cd1826f3ca">Made in Abyss - 01 ~ 13 [1080p][GER]</a></div></td>
  <td class="col-actions col-actions-guest"></td>
  <td class="col-date tl-hide-md"><span data-utc="2020-08-12 14:11">2020-08-12 14:11</span></td>
  <td class="col-size tl-hide-md">10.7 GB</td>
  <td class="col-se"><span class="tl-se">1</span><span class="tl-ext tl-ext-nc">(2)</span></td>
  <td class="col-le"><span class="tl-le">0</span><span class="tl-ext tl-ext-nc">(1)</span></td>
  <td class="col-dl tl-hide-sm">552<span class="tl-ext tl-ext-nc">(351)</span></td>
  <td class="col-uploader tl-hide-lg"><span>Erai-raws</span></td>
</tr>
<span class="tl-count">Showing 1–1 of 1 torrents</span>
"""


def test_a_listing_row_reads_as_nyaa_s_rows_do() -> None:
    (row,), total = anirena.parse_listing(ROW)
    assert total == 1
    assert row["title"] == "[Erai-raws] Made in Abyss - 01 ~ 13 [1080p][GER]"  # its group put back
    assert row["seeders"] == 2 and row["leechers"] == 1 and row["downloads"] == 552  # the larger count
    assert row["size_bytes"] == 10_700_000_000 and row["published_at"].startswith("2020-08-12T14:11")
    assert row["publisher"] == "Erai-raws" and row["quality"] == "1080p"
    assert row["detail_url"] == anirena.detail_url(row["id"])
    assert anirena.torrent_id(row["download_url"]) == row["id"]
    assert anirena.torrent_id("https://evil.example/torrent/" + row["id"]) is None


def test_filter_terms_leave_out_what_is_written_with_an_exclamation_mark() -> None:
    terms = split_filter_terms('German, !720p; "dual audio"')
    assert terms == ["german", "!720p", "dual audio"]
    assert terms_match("Show [1080p] German", terms)
    assert not terms_match("Show [720p] German", terms)
    assert terms_match("Show Dual Audio", terms)
    assert not terms_match("Show", terms)
    assert terms_match("Show 1080p", ["!720p"])  # leaving out alone: everything else stays
