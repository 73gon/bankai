/**
 * The review studio of a German dub: both sound tracks as waveforms over the picture, the offset and drift set by
 * ear and eye, then approved. Opened from the Movies & Shows queue (pages/Library.tsx).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Download, Minus, Pause, Play, Plus, RotateCcw, SlidersHorizontal } from '@/icons';
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, Input, Popover, PopoverContent, PopoverTrigger, Skeleton, Slider, Spinner, ToggleGroup, ToggleGroupItem, cn } from '@zonsh/ui';
import { toast } from '@/lib/toast';
import { api, type AudioCacheStatus, type AudioTrack, type MediaInfo, type TitleRow, type TorrentCandidate } from '@/lib/api';
import { formatBytes } from '@/lib/utils';
import { BarGroup, Fact, LaneHead } from '@/components/review/studio-parts';
import { EMPTY_TORRENT_FILTERS, QUALITY_ITEMS, TorrentPicker, nullableNumber, torrentContext, type TorrentFilters } from '@/components/review/torrent-picker';

function decodePeaks(b64: string): Uint8Array {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

type WaveBuffer = {
  peaks: Uint8Array;
  start: number;
  dur: number;
};

type TimelineRange = {
  start: number;
  end: number;
};

const OVERVIEW_WAVEFORM_HEIGHT = 54;
// The plots are dark in both themes, as the video beside them is (their boxes carry `dark`), so these colours are fixed.
const ENGLISH_WAVE_COLOR = '#9fd2ee';
const GERMAN_WAVE_COLOR = '#f3ece6';

function mergeTimelineRanges(ranges: TimelineRange[]): TimelineRange[] {
  const sorted = ranges
    .filter(
      (range) =>
        Number.isFinite(range.start)
        && Number.isFinite(range.end)
        && range.end > range.start,
    )
    .sort((a, b) => a.start - b.start);
  const merged: TimelineRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 0.15) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function intersectTimelineRanges(
  first: TimelineRange[],
  second: TimelineRange[],
): TimelineRange[] {
  const left = mergeTimelineRanges(first);
  const right = mergeTimelineRanges(second);
  const intersections: TimelineRange[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const start = Math.max(left[leftIndex].start, right[rightIndex].start);
    const end = Math.min(left[leftIndex].end, right[rightIndex].end);
    if (end > start) intersections.push({ start, end });
    if (left[leftIndex].end < right[rightIndex].end) leftIndex += 1;
    else rightIndex += 1;
  }
  return mergeTimelineRanges(intersections);
}

function fmtClock(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function fmtClockMs(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const totalMs = Math.round(s * 1000);
  const m = Math.floor(totalMs / 60_000);
  const sec = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${m}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function WaveformReview({ entry, onClose }: { entry: TitleRow; onClose: () => void }) {
  const path = entry.path as string;
  const [info, setInfo] = useState<MediaInfo | null>(null);
  // A large file's audio, read once before its waveforms and clips can come quickly.
  const [audioPrep, setAudioPrep] = useState<AudioCacheStatus | null>(null);
  const audioReady = audioPrep == null || audioPrep.ready;
  const [engStream, setEngStream] = useState<number | null>(null);
  const [gerStream, setGerStream] = useState<number | null>(null);
  // Both lanes are fetched as WIDE track-time buffers (3× the view) so panning
  // and zooming redraw instantly from memory (real-time), and each lane is
  // robustly scaled to its visible loudness so quiet dialogue stays readable.
  const [engBuf, setEngBuf] = useState<WaveBuffer | null>(null);
  const [gerBuf, setGerBuf] = useState<WaveBuffer | null>(null);
  const [engOverviewBuf, setEngOverviewBuf] = useState<WaveBuffer | null>(null);
  const [gerOverviewBuf, setGerOverviewBuf] = useState<WaveBuffer | null>(null);
  const [engOverviewLoading, setEngOverviewLoading] = useState(false);
  const [gerOverviewLoading, setGerOverviewLoading] = useState(false);
  const [cachedVideoRanges, setCachedVideoRanges] = useState<TimelineRange[]>([]);
  const [bufferedVideoRanges, setBufferedVideoRanges] = useState<TimelineRange[]>([]);
  const [cachedGermanRanges, setCachedGermanRanges] = useState<TimelineRange[]>([]);
  const [bufferedGermanRanges, setBufferedGermanRanges] = useState<TimelineRange[]>([]);
  const [readinessMode, setReadinessMode] = useState<'both' | 'eng' | 'ger'>('both');
  const [loading, setLoading] = useState(true);
  const [delayMs, setDelayMs] = useState(0);
  const [savedDelay, setSavedDelay] = useState(0);
  // Drift correction: time-stretch factor for the German track (atempo). 1 =
  // no stretch. >1 speeds it up (shorter), <1 slows it down (longer). Applied
  // on top of the constant delay so a dub that slowly slides out of sync
  // (e.g. PAL 25fps vs 23.976) can be corrected.
  const [stretch, setStretch] = useState(1);
  const [stretchInput, setStretchInput] = useState('1.000000');
  const [windowSec, setWindowSec] = useState(30);
  const [center, setCenter] = useState(60);
  const [playing, setPlaying] = useState<'none' | 'both' | 'eng' | 'ger'>('none');
  const [busy, setBusy] = useState<string | null>(null);
  const [canvasW, setCanvasW] = useState(800);
  const [canvasH, setCanvasH] = useState(() => {
    try {
      const v = parseInt(localStorage.getItem('bankai:review-lane-height') || '', 10);
      if (Number.isFinite(v) && v >= 100 && v <= 640) return v;
    } catch {
      /* not kept: as below */
    }
    // The two lanes take what the header, the overviews and the control bar leave.
    if (window.innerWidth < 1024) return 120;
    return Math.max(100, Math.min(640, Math.round((window.innerHeight - 330) / 40) * 20));
  });
  function chooseHeight(value: number) {
    setCanvasH(value);
    try {
      localStorage.setItem('bankai:review-lane-height', String(value));
    } catch {
      /* not kept */
    }
  }
  const [dragging, setDragging] = useState(false);
  // Playback quality for the video preview (px height). 360p..1080p. Persisted
  // so the choice carries over to the next review.
  const [quality, setQuality] = useState(() => {
    try {
      const v = parseInt(localStorage.getItem('bankai:review-quality') || '', 10);
      return [360, 480, 720, 1080].includes(v) ? v : 480;
    } catch {
      return 480;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('bankai:review-quality', String(quality));
    } catch {
      /* ignore */
    }
  }, [quality]);
  // Seek position within the current window, 0..1. Click a lane / drag the
  // playhead to move it; playback starts from here.
  const [seekFrac, setSeekFrac] = useState(0);
  const [videoLoading, setVideoLoading] = useState(true);
  const [videoRetryNonce, setVideoRetryNonce] = useState(0);
  const [gerLoading, setGerLoading] = useState(false);
  const playbackBusyRef = useRef(true);
  playbackBusyRef.current = videoLoading || playing !== 'none';
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceCandidates, setReplaceCandidates] = useState<TorrentCandidate[]>([]);
  const [replaceLoading, setReplaceLoading] = useState(false);
  const [replaceFilters, setReplaceFilters] = useState<TorrentFilters>(EMPTY_TORRENT_FILTERS);

  const wrapRef = useRef<HTMLDivElement>(null);
  const engOverviewCanvas = useRef<HTMLCanvasElement>(null);
  const engCanvas = useRef<HTMLCanvasElement>(null);
  const gerCanvas = useRef<HTMLCanvasElement>(null);
  const gerOverviewCanvas = useRef<HTMLCanvasElement>(null);
  const gerAudio = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const dragRef = useRef<{ x: number; delay: number } | null>(null);
  const overviewDragRef = useRef<{
    pointerId: number;
    grabOffset: number;
  } | null>(null);
  const engHeadRef = useRef<HTMLDivElement>(null);
  const gerHeadRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const livePosRef = useRef(0);
  const resumeModeRef = useRef<'both' | 'eng' | 'ger'>('both');
  const seekFracRef = useRef(0);
  const playTokenRef = useRef(0);
  const playbackStartOffsetRef = useRef(0);
  const videoRetryAttemptsRef = useRef(0);
  const videoRetryKeyRef = useRef('');
  const videoRetryTimerRef = useRef<number | undefined>(undefined);

  const duration = info?.duration ?? 0;
  const engTrack = info?.audio_tracks.find((t) => t.index === engStream) ?? null;
  const gerTrack = info?.audio_tracks.find((t) => t.index === gerStream) ?? null;
  const engOverviewDuration = engTrack?.duration ?? duration;
  const gerOverviewDuration = gerTrack?.duration ?? duration;
  const viewStart = Math.max(0, center - windowSec / 2);
  const pxPerSec = canvasW / windowSec;
  // Reusable preview segments make nearby seeks hit the same cached file.
  // Each segment also contains the next segment, so normal forward panning is
  // already available while the user is inspecting the current section.
  const videoSegmentSec = Math.min(60, Math.max(10, windowSec));
  const videoClipStart = Math.floor(viewStart / videoSegmentSec) * videoSegmentSec;
  const videoClipLen = Math.max(
    1,
    Math.min(120, duration > 0 ? duration - videoClipStart : videoSegmentSec * 2, videoSegmentSec * 2),
  );
  const videoPreviewKey = [path, quality, engStream ?? 'none'].join('|');
  const readyCachedRanges = useMemo(
    () =>
      readinessMode === 'eng'
        ? cachedVideoRanges
        : intersectTimelineRanges(cachedVideoRanges, cachedGermanRanges),
    [readinessMode, cachedVideoRanges, cachedGermanRanges],
  );
  const readyBufferedRanges = useMemo(
    () =>
      readinessMode === 'eng'
        ? bufferedVideoRanges
        : intersectTimelineRanges(bufferedVideoRanges, bufferedGermanRanges),
    [readinessMode, bufferedVideoRanges, bufferedGermanRanges],
  );
  const readinessLabel =
    readinessMode === 'eng'
      ? 'English'
      : readinessMode === 'ger'
        ? 'German'
        : 'both';

  function germanClipForReference(referenceStart: number, span: number) {
    const sourceStart = (referenceStart - delayMs / 1000) * stretch;
    const lead =
      sourceStart < 0
        ? Math.min(span, -sourceStart / stretch)
        : 0;
    return {
      sourceStart: Math.max(0, sourceStart),
      lead,
    };
  }

  // Move both lane playheads to a fraction (0..1) of the window.
  function parkHeads(frac: number) {
    for (const r of [engHeadRef, gerHeadRef]) {
      if (r.current) {
        r.current.style.opacity = '1';
        r.current.style.transform = `translateX(${frac * canvasW}px)`;
      }
    }
  }

  function discardGermanAudio() {
    const audio = gerAudio.current;
    if (audio) {
      audio.pause();
      audio.onloadedmetadata = null;
      audio.onloadeddata = null;
      audio.oncanplay = null;
      audio.onprogress = null;
      audio.onended = null;
      audio.removeAttribute('src');
      audio.load();
      gerAudio.current = null;
    }
    setBufferedGermanRanges([]);
  }

  function haltAudioVideo(discardGerman = false) {
    playTokenRef.current += 1;
    gerAudio.current?.pause();
    if (discardGerman) discardGermanAudio();
    if (videoRef.current) videoRef.current.pause();
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }

  // Hard stop — reset the playheads to the parked seek position.
  function stopAll(discardGerman = false) {
    haltAudioVideo(discardGerman);
    parkHeads(seekFracRef.current);
    setPlaying('none');
  }

  // Pause, but remember where we are so Play resumes from here (no rewind).
  function pauseAt() {
    haltAudioVideo();
    const f = livePosRef.current;
    seekFracRef.current = f;
    setSeekFrac(f);
    parkHeads(f);
    setPlaying('none');
  }

  function togglePlay() {
    if (playing !== 'none') pauseAt();
    else playSection('both');
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const m = await api.mediaInfo(path);
        if (cancelled) return;
        setInfo(m);
        setAudioPrep(m.audio_cache ?? null);
        setDelayMs(m.delay_ms);
        setSavedDelay(m.delay_ms);
        setStretch(1);
        setStretchInput('1.000000');
        const g = m.audio_tracks.find((t) => t.is_german);
        const e = m.audio_tracks.find((t) => t.language === 'eng' && !t.is_german) ?? m.audio_tracks.find((t) => !t.is_german) ?? m.audio_tracks[0];
        const gi = g ? g.index : null;
        const ei = e ? e.index : null;
        setGerStream(gi);
        setEngStream(ei);
        // Open ~1/3 into the runtime — usually dialogue-heavy, easy to align.
        setCenter(Math.max(60, (m.duration ?? 600) * 0.35));
      } catch (e: any) {
        if (!cancelled) toast.error(e.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      stopAll(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // Keep the canvases the width of their container.
  useEffect(() => {
    const compute = () => {
      const el = wrapRef.current;
      if (el) setCanvasW(Math.max(320, el.clientWidth));
    };
    compute();
    const el = wrapRef.current;
    const ro = el ? new ResizeObserver(compute) : null;
    if (ro && el) ro.observe(el);
    window.addEventListener('resize', compute);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', compute);
    };
  }, [loading]);

  // Windowed waveform fetch (debounced). Both lanes are fetched as WIDE
  // track-time buffers so panning/zooming redraw instantly from memory and
  // only re-fetch once the drag settles. German uses the same global affine
  // mapping as playback/repack: source_time = (reference_time - delay) * rate.
  useEffect(() => {
    if (dragging) return;
    // Backend caps bins at 4000 — never request more or it 422s (which would
    // silently leave a lane blank). A two-window buffer and four bins per
    // pixel retain roughly two independent measurements per visible pixel.
    const MAX_BINS = 4000;
    const bins = Math.min(MAX_BINS, Math.max(800, Math.round(canvasW * 4)));
    const bufDur = windowSec * 2;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const fetchOne = async (run: () => Promise<void>): Promise<void> => {
      for (let attempt = 0; attempt < 2 && !cancelled; attempt++) {
        try {
          await run();
          return;
        } catch (error) {
          // Being prepared: asked again once it is ready (audioReady), not now.
          if ((error as { preparing?: boolean }).preparing) return;
          if (attempt === 0) {
            await new Promise<void>((resolve) => {
              retryTimer = setTimeout(resolve, 1200);
            });
          }
        }
      }
    };
    const fetchAll = async (): Promise<void> => {
      const tasks: Promise<void>[] = [];
      if (engStream != null) {
        const start = Math.max(0, viewStart - windowSec);
        tasks.push(fetchOne(async () => {
          const w = await api.waveform(path, engStream, start, bufDur, bins);
          if (!cancelled) setEngBuf({ peaks: decodePeaks(w.peaks), start, dur: bufDur });
        }));
      }
      if (gerStream != null) {
        if (!cancelled) setGerLoading(true);
        // Keep the mapped source window within the backend's 1800s cap. At
        // ordinary drift factors this retains a full visible-window margin.
        const visibleSourceDur = windowSec * stretch;
        const margin = Math.min(windowSec / 2, Math.max(0, (1800 - visibleSourceDur) / (2 * stretch)));
        const mappedStart = (viewStart - margin - delayMs / 1000) * stretch;
        const mappedEnd = (viewStart + windowSec + margin - delayMs / 1000) * stretch;
        const start = Math.max(0, mappedStart);
        const dur = Math.max(0.05, Math.min(1800, mappedEnd - start));
        tasks.push(fetchOne(async () => {
          const w = await api.waveform(path, gerStream, start, dur, bins);
          if (!cancelled) setGerBuf({ peaks: decodePeaks(w.peaks), start, dur });
        }));
      }
      await Promise.allSettled(tasks);
      if (!cancelled) setGerLoading(false);
    };
    const t = setTimeout(() => void fetchAll(), 200);
    return () => {
      cancelled = true;
      clearTimeout(t);
      if (retryTimer) clearTimeout(retryTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, engStream, gerStream, viewStart, windowSec, canvasW, dragging, delayMs, stretch, audioReady]);

  // Fetch compact full-track overviews in backend-safe 30-minute chunks.
  // Chunks are requested sequentially so this background work consumes only
  // one transcoder slot and cannot crowd out the detailed lanes or preview.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function fetchChunk(
      stream: number,
      start: number,
      dur: number,
      bins: number,
    ) {
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await api.waveform(path, stream, start, dur, bins);
        } catch (error) {
          lastError = error;
          if (cancelled || (error as { preparing?: boolean }).preparing) throw error;
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
      throw lastError;
    }

    async function fetchOverview(
      stream: number,
      totalDuration: number,
    ): Promise<WaveBuffer> {
      const targetBins = 4000;
      const pieces: Uint8Array[] = [];
      let totalBins = 0;
      for (let start = 0; start < totalDuration && !cancelled; start += 1800) {
        const chunkDur = Math.min(1800, totalDuration - start);
        const chunkBins = Math.max(
          50,
          Math.round(targetBins * (chunkDur / totalDuration)),
        );
        const response = await fetchChunk(stream, start, chunkDur, chunkBins);
        const peaks = decodePeaks(response.peaks);
        pieces.push(peaks);
        totalBins += peaks.length;
      }
      const peaks = new Uint8Array(totalBins);
      let offset = 0;
      for (const piece of pieces) {
        peaks.set(piece, offset);
        offset += piece.length;
      }
      return { peaks, start: 0, dur: totalDuration };
    }

    setEngOverviewBuf(null);
    setGerOverviewBuf(null);
    setEngOverviewLoading(engStream != null && engOverviewDuration > 0);
    setGerOverviewLoading(gerStream != null && gerOverviewDuration > 0);
    const loadOverviews = async () => {
      // Full-track decoding is useful context but must never compete with a
      // requested seek/play. Wait until the preview is idle, then use the
      // persistent waveform cache chunk by chunk.
      if (playbackBusyRef.current) {
        timer = setTimeout(() => void loadOverviews(), 5000);
        return;
      }
      // German is the independently transcoded preview and therefore the lane
      // whose readiness matters most. Never make it wait behind a full English
      // overview on a cold cache.
      if (gerStream != null && gerOverviewDuration > 0) {
        try {
          const overview = await fetchOverview(gerStream, gerOverviewDuration);
          if (!cancelled) setGerOverviewBuf(overview);
        } catch {
          // The detailed lanes remain usable if a full overview cannot decode.
        } finally {
          if (!cancelled) setGerOverviewLoading(false);
        }
      }
      if (engStream != null && engOverviewDuration > 0 && !cancelled) {
        try {
          const overview = await fetchOverview(engStream, engOverviewDuration);
          if (!cancelled) setEngOverviewBuf(overview);
        } catch {
          // The detailed lanes remain usable if a full overview cannot decode.
        } finally {
          if (!cancelled) setEngOverviewLoading(false);
        }
      }
    };
    timer = setTimeout(() => void loadOverviews(), 4000);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [path, engStream, gerStream, engOverviewDuration, gerOverviewDuration, audioReady]);

  // While the audio is read once, how far it is, asked every few seconds; ready, the lanes load.
  useEffect(() => {
    if (!audioPrep || audioPrep.ready) return;
    let live = true;
    const timer = window.setInterval(() => {
      api.mediaInfo(path).then((m) => { if (live) setAudioPrep(m.audio_cache ?? null); }).catch(() => undefined);
    }, 4000);
    return () => { live = false; window.clearInterval(timer); };
  }, [path, audioPrep?.ready]);

  function markVideoClipCached(start: number, len: number) {
    if (!Number.isFinite(start) || !Number.isFinite(len) || len <= 0) return;
    setCachedVideoRanges((current) =>
      mergeTimelineRanges([...current, { start, end: start + len }]),
    );
  }

  function markGermanClipCached(start: number, len: number) {
    if (!Number.isFinite(start) || !Number.isFinite(len) || len <= 0) return;
    setCachedGermanRanges((current) =>
      mergeTimelineRanges([...current, { start, end: start + len }]),
    );
  }

  function captureVideoBuffered(media: HTMLVideoElement) {
    if (media !== videoRef.current) return;
    const clipStart = Number(media.dataset.clipStart);
    if (!Number.isFinite(clipStart)) return;
    const ranges: TimelineRange[] = [];
    for (let index = 0; index < media.buffered.length; index++) {
      ranges.push({
        start: clipStart + media.buffered.start(index),
        end: clipStart + media.buffered.end(index),
      });
    }
    setBufferedVideoRanges(mergeTimelineRanges(ranges));
  }

  function videoReadyForCurrentView(media: HTMLVideoElement): boolean {
    const clipStart = Number(media.dataset.clipStart);
    const clipLen = Number(media.dataset.clipLen);
    return (
      media === videoRef.current
      && !media.error
      && media.dataset.previewKey === videoPreviewKey
      && Number.isFinite(clipStart)
      && Number.isFinite(clipLen)
      && viewStart >= clipStart
      && viewStart + windowSec <= clipStart + clipLen + 0.01
      && media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
      && !media.seeking
    );
  }

  function settleVideoReadiness(media: HTMLVideoElement) {
    const ready = videoReadyForCurrentView(media);
    setVideoLoading(!ready);
    if (ready) {
      videoRetryAttemptsRef.current = 0;
      if (videoRetryTimerRef.current) window.clearTimeout(videoRetryTimerRef.current);
      captureVideoBuffered(media);
    }
  }

  function retryVideoPreview(media: HTMLVideoElement) {
    if (media !== videoRef.current || videoRetryAttemptsRef.current >= 3) return;
    videoRetryAttemptsRef.current += 1;
    if (videoRetryTimerRef.current) window.clearTimeout(videoRetryTimerRef.current);
    videoRetryTimerRef.current = window.setTimeout(
      () => setVideoRetryNonce((value) => value + 1),
      400 * videoRetryAttemptsRef.current,
    );
  }

  useEffect(() => () => {
    if (videoRetryTimerRef.current) window.clearTimeout(videoRetryTimerRef.current);
  }, []);

  function captureGermanBuffered(media: HTMLAudioElement) {
    if (media !== gerAudio.current) return;
    const clipStart = Number(media.dataset.clipStart);
    if (!Number.isFinite(clipStart)) return;
    const ranges: TimelineRange[] = [];
    for (let index = 0; index < media.buffered.length; index++) {
      ranges.push({
        start: clipStart + media.buffered.start(index),
        end: clipStart + media.buffered.end(index),
      });
    }
    setBufferedGermanRanges(mergeTimelineRanges(ranges));
  }

  // Cached previews depend on the segment grid, quality, and embedded English
  // track. Restore matching disk-cache ranges when review opens or the cache
  // key changes; new prefetches are merged into this map in real time.
  useEffect(() => {
    let cancelled = false;
    setCachedVideoRanges([]);
    setBufferedVideoRanges([]);
    if (duration > 0) {
      void api
        .videoClipCache(path, videoSegmentSec, quality, engStream)
        .then((result) => {
          if (!cancelled) {
            setCachedVideoRanges((current) =>
              mergeTimelineRanges([...current, ...result.ranges]),
            );
          }
        })
        .catch(() => {
          // Cache visualization is optional; preview loading still works.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [path, quality, engStream, videoSegmentSec, duration]);

  // German preview clips use the same reference-time grid as the video. Their
  // keys also include the current delay and drift factor, so an alignment
  // adjustment deliberately starts a fresh, truthful readiness map.
  useEffect(() => {
    let cancelled = false;
    setCachedGermanRanges([]);
    setBufferedGermanRanges([]);
    if (gerAudio.current) stopAll(true);
    if (duration > 0 && gerStream != null) {
      void api
        .audioClipCache(path, gerStream, videoSegmentSec, delayMs, stretch)
        .then((result) => {
          if (!cancelled) {
            setCachedGermanRanges((current) =>
              mergeTimelineRanges([...current, ...result.ranges]),
            );
          }
        })
        .catch(() => {
          // Cache visualization is optional; preview loading still works.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [path, gerStream, videoSegmentSec, duration, delayMs, stretch]);

  // Load a cache-aligned video segment with only a tiny debounce.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const requestKey = `${videoPreviewKey}|${videoClipStart}|${videoClipLen}`;
    if (videoRetryKeyRef.current !== requestKey) {
      videoRetryKeyRef.current = requestKey;
      videoRetryAttemptsRef.current = 0;
      if (videoRetryTimerRef.current) window.clearTimeout(videoRetryTimerRef.current);
    }
    const loadedStart = Number(v.dataset.clipStart);
    const loadedLen = Number(v.dataset.clipLen);
    const canReuseCurrentClip =
      Boolean(v.currentSrc)
      && !v.error
      && v.readyState >= HTMLMediaElement.HAVE_METADATA
      && v.dataset.previewKey === videoPreviewKey
      && Number.isFinite(loadedStart)
      && Number.isFinite(loadedLen)
      && viewStart >= loadedStart
      && viewStart + windowSec <= loadedStart + loadedLen + 0.01;
    if (canReuseCurrentClip) {
      setVideoLoading(true);
      try {
        v.currentTime = Math.max(0, viewStart - loadedStart);
      } catch {
        /* metadata may still be settling; playback will seek after it loads */
      }
      settleVideoReadiness(v);
      return;
    }
    setVideoLoading(true);
    setBufferedVideoRanges([]);
    if (gerAudio.current) discardGermanAudio();
    const t = setTimeout(() => {
      // Keep the HQ reference picture and English track in one clip. A single
      // browser media clock guarantees that they cannot appear offset simply
      // because two independently fetched elements started at different times.
      v.src = api.videoClipUrl(path, videoClipStart, videoClipLen, quality, engStream);
      v.dataset.clipStart = String(videoClipStart);
      v.dataset.clipLen = String(videoClipLen);
      v.dataset.previewKey = videoPreviewKey;
      v.load();
    }, 75);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    path,
    videoClipStart,
    videoClipLen,
    videoPreviewKey,
    videoRetryNonce,
    quality,
    engStream,
    viewStart,
    windowSec,
  ]);

  // Warm the nearby reusable video and German-audio segments after the current
  // preview settles. Fetches remain sequential so review preparation consumes
  // at most one ffmpeg slot and cannot starve interactive playback.
  useEffect(() => {
    const controller = new AbortController();
    const nearbyStarts = [
      Math.max(0, videoClipStart - videoSegmentSec),
      videoClipStart,
      videoClipStart + videoSegmentSec,
    ].filter(
      (start, index, values) =>
        (duration <= 0 || start < duration)
        && values.indexOf(start) === index,
    );
    const timer = setTimeout(async () => {
      for (const start of nearbyStarts) {
        if (controller.signal.aborted) break;
        try {
          const span = Math.max(
            1,
            Math.min(120, duration > 0 ? duration - start : videoSegmentSec * 2, videoSegmentSec * 2),
          );
          if (start !== videoClipStart) {
            const videoResponse = await fetch(
              api.videoClipUrl(path, start, span, quality, engStream),
              {
                signal: controller.signal,
                cache: 'force-cache',
              },
            );
            if (videoResponse.ok && !controller.signal.aborted) {
              markVideoClipCached(start, span);
            }
            await videoResponse.body?.cancel();
          }
          if (gerStream != null && !controller.signal.aborted) {
            const germanClip = germanClipForReference(start, span);
            const audioResponse = await fetch(
              api.audioClipUrl(
                path,
                gerStream,
                germanClip.sourceStart,
                span,
                germanClip.lead,
                stretch,
              ),
              {
                signal: controller.signal,
                cache: 'force-cache',
              },
            );
            if (audioResponse.ok && !controller.signal.aborted) {
              markGermanClipCached(start, span);
            }
            await audioResponse.body?.cancel();
          }
        } catch {
          if (controller.signal.aborted) break;
        }
      }
    }, 750);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    path,
    videoClipStart,
    videoSegmentSec,
    duration,
    quality,
    engStream,
    gerStream,
    delayMs,
    stretch,
  ]);

  function fillReferenceRanges(
    ctx: CanvasRenderingContext2D,
    W: number,
    H: number,
    ranges: TimelineRange[],
    color: string,
  ) {
    ctx.fillStyle = color;
    for (const range of ranges) {
      const start = Math.max(viewStart, range.start);
      const end = Math.min(viewStart + windowSec, range.end);
      if (end <= start) continue;
      ctx.fillRect(
        ((start - viewStart) / windowSec) * W,
        0,
        Math.max(1, ((end - start) / windowSec) * W),
        H,
      );
    }
  }

  function drawGrid(ctx: CanvasRenderingContext2D, W: number, H: number) {
    ctx.clearRect(0, 0, W, H);
    fillReferenceRanges(
      ctx,
      W,
      H,
      readyCachedRanges,
      'rgba(148,163,184,0.16)',
    );
    fillReferenceRanges(
      ctx,
      W,
      H,
      readyBufferedRanges,
      'rgba(226,232,240,0.20)',
    );
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    for (let s = Math.ceil(viewStart); s < viewStart + windowSec; s++) {
      ctx.fillRect((s - viewStart) * pxPerSec, 0, 1, H);
    }
  }

  function finishLane(ctx: CanvasRenderingContext2D, W: number, H: number) {
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.fillRect(0, H / 2, W, 1);
  }

  function drawBoundary(ctx: CanvasRenderingContext2D, x: number, height: number, color: string) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.max(0, Math.min(ctx.canvas.width - 3, x - 1)), 0, 3, height);
  }

  // Draw one lane from a wide track-time buffer. `delaySec` shifts the buffer
  // (0 for the reference/English lane, delayMs for German). `stretch` previews
  // drift from the global timeline origin, exactly like ffmpeg atempo followed
  // by mkvmerge delay during the final repack. The backend's fixed loudness
  // scale is retained so quiet and loud scenes remain visually comparable. At
  // close zoom levels the buffer contains detailed PCM RMS samples;
  // interpolation avoids throwing away sub-pixel transitions.
  function drawLane(
    canvas: HTMLCanvasElement | null,
    buf: WaveBuffer | null,
    delaySec: number,
    color: string,
    trackDuration: number,
    stretch = 1,
  ) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    drawGrid(ctx, W, H);
    if (buf && buf.peaks.length) {
      const bn = buf.peaks.length;
      const vals = new Float32Array(W);
      for (let x = 0; x < W; x++) {
        const viewTime = viewStart + (x / W) * windowSec;
        const trackTime = (viewTime - delaySec) * stretch;
        const position = ((trackTime - buf.start) / buf.dur) * (bn - 1);
        const left = Math.floor(position);
        const mix = position - left;
        const a = left >= 0 && left < bn ? buf.peaks[left] : 0;
        const b = left + 1 >= 0 && left + 1 < bn ? buf.peaks[left + 1] : a;
        vals[x] = a + (b - a) * mix;
      }
      // Backend values already use a fixed perceived-loudness scale. Do not
      // normalise each viewport: doing so made a quiet scene look as loud as
      // an explosion and was the main source of misleading visual spikes.
      ctx.fillStyle = color;
      for (let x = 0; x < W; x++) {
        const h = Math.min(1, vals[x] / 127) * (H / 2 - 2);
        ctx.fillRect(x, H / 2 - h, 1, h * 2);
      }
    }
    finishLane(ctx, W, H);
    const trackStartReference = delaySec;
    const trackEndReference = delaySec + trackDuration / stretch;
    if (trackStartReference >= viewStart && trackStartReference <= viewStart + windowSec) {
      drawBoundary(ctx, ((trackStartReference - viewStart) / windowSec) * W, H, '#4ade80');
    }
    if (trackEndReference >= viewStart && trackEndReference <= viewStart + windowSec) {
      drawBoundary(ctx, ((trackEndReference - viewStart) / windowSec) * W, H, '#f87171');
    }
  }

  function drawOverviewLane(
    canvas: HTMLCanvasElement | null,
    buf: WaveBuffer | null,
    trackDuration: number,
    referenceDuration: number,
    color: string,
    lane: 'eng' | 'ger',
  ) {
    if (!canvas || trackDuration <= 0 || referenceDuration <= 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    const trackTimeForReference = (referenceTime: number) =>
      lane === 'ger'
        ? (referenceTime - delayMs / 1000) * stretch
        : referenceTime;
    const xForReferenceTime = (referenceTime: number) =>
      (Math.min(referenceDuration, Math.max(0, referenceTime)) / referenceDuration) * W;
    const fillReadyRanges = (ranges: TimelineRange[], fill: string) => {
      ctx.fillStyle = fill;
      for (const range of ranges) {
        if (range.end <= 0 || range.start >= referenceDuration) continue;
        const left = xForReferenceTime(range.start);
        const right = xForReferenceTime(range.end);
        ctx.fillRect(left, 0, Math.max(1, right - left), H);
      }
    };

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.fillRect(0, 0, W, H);
    fillReadyRanges(readyCachedRanges, 'rgba(148,163,184,0.22)');
    fillReadyRanges(readyBufferedRanges, 'rgba(226,232,240,0.30)');
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    for (let tick = 1; tick < 10; tick++) {
      ctx.fillRect(Math.round((tick / 10) * W), 0, 1, H);
    }

    if (buf && buf.peaks.length > 0) {
      const count = buf.peaks.length;
      ctx.fillStyle = color;
      for (let x = 0; x < W; x++) {
        const referenceStart = (x / W) * referenceDuration;
        const referenceEnd = ((x + 1) / W) * referenceDuration;
        const trackStart = trackTimeForReference(referenceStart);
        const trackEnd = trackTimeForReference(referenceEnd);
        const positionStart = ((trackStart - buf.start) / buf.dur) * count;
        const positionEnd = ((trackEnd - buf.start) / buf.dur) * count;
        const lower = Math.min(positionStart, positionEnd);
        const upper = Math.max(positionStart, positionEnd);
        const from = Math.max(0, Math.floor(lower));
        const to = Math.min(count, Math.max(from + 1, Math.ceil(upper)));
        let peak = 0;
        if (upper > 0 && lower < count) {
          for (let index = from; index < to; index++) {
            peak = Math.max(peak, buf.peaks[index]);
          }
        }
        const height = Math.min(1, peak / 127) * (H / 2 - 2);
        ctx.fillRect(x, H / 2 - height, 1, height * 2);
      }
    }

    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.fillRect(0, H / 2, W, 1);

    const left = xForReferenceTime(viewStart);
    const right = xForReferenceTime(viewStart + windowSec);
    ctx.fillStyle = lane === 'ger'
      ? 'rgba(226,40,66,0.16)'
      : 'rgba(56,189,248,0.10)';
    ctx.fillRect(left, 0, Math.max(2, right - left), H);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.strokeRect(left + 1, 1, Math.max(1, right - left - 2), H - 2);
    ctx.fillStyle = color;
    ctx.fillRect(left, 0, 3, H);
    ctx.fillRect(Math.max(left, right - 3), 0, 3, H);

    const parkedReferenceTime = viewStart + seekFrac * windowSec;
    const parkedX = xForReferenceTime(parkedReferenceTime);
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.fillRect(parkedX, 0, 1, H);

    const trackStartReference = lane === 'ger' ? delayMs / 1000 : 0;
    const trackEndReference = lane === 'ger'
      ? delayMs / 1000 + trackDuration / stretch
      : trackDuration;
    drawBoundary(ctx, xForReferenceTime(trackStartReference), H, '#4ade80');
    drawBoundary(ctx, xForReferenceTime(trackEndReference), H, '#f87171');
  }

  function drawEng() {
    drawLane(engCanvas.current, engBuf, 0, ENGLISH_WAVE_COLOR, engOverviewDuration);
  }

  function drawGer() {
    drawLane(gerCanvas.current, gerBuf, delayMs / 1000, GERMAN_WAVE_COLOR, gerOverviewDuration, stretch);
  }

  useEffect(() => {
    drawEng();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engBuf, engOverviewDuration, canvasW, canvasH, windowSec, center, readyCachedRanges, readyBufferedRanges]);

  // German redraws on every delay change too — that's the smooth drag.
  useEffect(() => {
    drawGer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gerBuf, gerOverviewDuration, delayMs, stretch, canvasW, canvasH, windowSec, center, readyCachedRanges, readyBufferedRanges]);

  useEffect(() => {
    drawOverviewLane(
      engOverviewCanvas.current,
      engOverviewBuf,
      engOverviewDuration,
      engOverviewDuration,
      ENGLISH_WAVE_COLOR,
      'eng',
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    engOverviewBuf,
    engOverviewDuration,
    canvasW,
    center,
    windowSec,
    seekFrac,
    readyCachedRanges,
    readyBufferedRanges,
  ]);

  useEffect(() => {
    drawOverviewLane(
      gerOverviewCanvas.current,
      gerOverviewBuf,
      gerOverviewDuration,
      engOverviewDuration,
      GERMAN_WAVE_COLOR,
      'ger',
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    gerOverviewBuf,
    gerOverviewDuration,
    engOverviewDuration,
    canvasW,
    center,
    windowSec,
    seekFrac,
    delayMs,
    stretch,
    readyCachedRanges,
    readyBufferedRanges,
  ]);

  function onGerDown(e: React.MouseEvent) {
    const startX = e.clientX;
    const origDelay = delayMs;
    dragRef.current = { x: e.clientX, delay: delayMs };
    let moved = false;
    setDragging(true);
    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (Math.abs(ev.clientX - startX) > 3) moved = true;
      const pps = canvasW / windowSec;
      const dxSec = (ev.clientX - d.x) / pps;
      setDelayMs(Math.round(d.delay + dxSec * 1000));
    };
    const onUp = (ev: MouseEvent) => {
      dragRef.current = null;
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (!moved) {
        // A click (not a drag) means "seek here", not "re-align".
        setDelayMs(origDelay);
        seekFromClientX(ev.clientX);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function overviewReferenceTime(
    clientX: number,
    canvas: HTMLCanvasElement,
  ) {
    const rect = canvas.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return fraction * engOverviewDuration;
  }

  function moveOverviewViewport(
    clientX: number,
    canvas: HTMLCanvasElement,
    grabOffset: number,
  ) {
    const referenceDuration = engOverviewDuration || duration;
    if (referenceDuration <= 0) return;
    const requestedCenter =
      overviewReferenceTime(clientX, canvas) - grabOffset;
    const halfWindow = Math.min(windowSec / 2, referenceDuration / 2);
    const maxCenter = Math.max(halfWindow, referenceDuration - halfWindow);
    setCenter(Math.max(halfWindow, Math.min(maxCenter, requestedCenter)));
  }

  function onOverviewPointerDown(
    event: React.PointerEvent<HTMLCanvasElement>,
  ) {
    event.preventDefault();
    const pointerTime = overviewReferenceTime(
      event.clientX,
      event.currentTarget,
    );
    const viewportCenter = viewStart + windowSec / 2;
    const withinViewport =
      pointerTime >= viewStart && pointerTime <= viewStart + windowSec;
    const grabOffset = withinViewport ? pointerTime - viewportCenter : 0;
    overviewDragRef.current = {
      pointerId: event.pointerId,
      grabOffset,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    resetSeekToStart();
    moveOverviewViewport(
      event.clientX,
      event.currentTarget,
      grabOffset,
    );
  }

  function onOverviewPointerMove(
    event: React.PointerEvent<HTMLCanvasElement>,
  ) {
    const drag = overviewDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    moveOverviewViewport(
      event.clientX,
      event.currentTarget,
      drag.grabOffset,
    );
  }

  function onOverviewPointerEnd(
    event: React.PointerEvent<HTMLCanvasElement>,
  ) {
    const drag = overviewDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    overviewDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function zoom(factor: number) {
    resetSeekToStart();
    setWindowSec((w) => Math.min(600, Math.max(1, Math.round(w * factor))));
  }

  function waitUntilMetadata(media: HTMLMediaElement, token: number): Promise<void> {
    if (media.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        media.removeEventListener('loadedmetadata', ready);
        media.removeEventListener('error', failed);
      };
      const ready = () => {
        cleanup();
        if (token === playTokenRef.current) resolve();
        else reject(new Error('playback superseded'));
      };
      const failed = () => {
        cleanup();
        reject(new Error('media failed to load'));
      };
      media.addEventListener('loadedmetadata', ready, { once: true });
      media.addEventListener('error', failed, { once: true });
    });
  }

  function waitUntilReady(media: HTMLMediaElement, token: number): Promise<void> {
    if (media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && !media.seeking) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        media.removeEventListener('canplay', ready);
        media.removeEventListener('seeked', ready);
        media.removeEventListener('loadeddata', ready);
        media.removeEventListener('error', failed);
      };
      const ready = () => {
        if (media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || media.seeking) return;
        cleanup();
        if (token === playTokenRef.current) resolve();
        else reject(new Error('playback superseded'));
      };
      const failed = () => {
        cleanup();
        reject(new Error('media failed to load'));
      };
      media.addEventListener('canplay', ready, { once: true });
      media.addEventListener('seeked', ready);
      media.addEventListener('loadeddata', ready);
      media.addEventListener('error', failed, { once: true });
    });
  }

  async function playSection(which: 'both' | 'eng' | 'ger') {
    resumeModeRef.current = which;
    setReadinessMode(which);
    stopAll();
    const token = ++playTokenRef.current;
    const startFrac = seekFracRef.current;
    const startOffset = startFrac * windowSec; // seconds into the window
    const desiredRefTime = viewStart + startOffset;
    const loadedVideo = videoRef.current;
    const loadedVideoStart = Number(loadedVideo?.dataset.clipStart);
    const loadedVideoLen = Number(loadedVideo?.dataset.clipLen);
    const canReuseLoadedVideo =
      Boolean(loadedVideo?.currentSrc)
      && loadedVideo?.dataset.previewKey === videoPreviewKey
      && Number.isFinite(loadedVideoStart)
      && Number.isFinite(loadedVideoLen)
      && desiredRefTime >= loadedVideoStart
      && desiredRefTime < loadedVideoStart + loadedVideoLen - 0.25;
    let activeClipStart = canReuseLoadedVideo ? loadedVideoStart : videoClipStart;
    if (
      !canReuseLoadedVideo
      && (
        desiredRefTime < videoClipStart
        || desiredRefTime >= videoClipStart + videoClipLen - 1
      )
    ) {
      activeClipStart = Math.floor(desiredRefTime / videoSegmentSec) * videoSegmentSec;
    }
    const activeClipLen = canReuseLoadedVideo
      ? loadedVideoLen
      : Math.max(
          1,
          Math.min(
            120,
            duration > 0 ? duration - activeClipStart : videoSegmentSec * 2,
            videoSegmentSec * 2,
          ),
        );
    const videoStartAt = desiredRefTime - activeClipStart;
    playbackStartOffsetRef.current = videoStartAt;
    let german: HTMLAudioElement | null = null;
    if (which !== 'eng' && gerStream != null) {
      const germanClip = germanClipForReference(activeClipStart, activeClipLen);
      const audioUrl = api.audioClipUrl(
        path,
        gerStream,
        germanClip.sourceStart,
        activeClipLen,
        germanClip.lead,
        stretch,
      );
      const audioKey = [
        path,
        gerStream,
        activeClipStart.toFixed(3),
        activeClipLen.toFixed(3),
        delayMs,
        stretch.toFixed(6),
      ].join('|');
      let a = gerAudio.current;
      if (!a || a.dataset.clipKey !== audioKey || !a.currentSrc) {
        discardGermanAudio();
        const freshAudio = new Audio();
        freshAudio.preload = 'auto';
        freshAudio.dataset.clipStart = String(activeClipStart);
        freshAudio.dataset.clipLen = String(activeClipLen);
        freshAudio.dataset.clipKey = audioKey;
        freshAudio.onloadedmetadata = () => {
          markGermanClipCached(activeClipStart, activeClipLen);
          captureGermanBuffered(freshAudio);
        };
        freshAudio.onloadeddata = () => captureGermanBuffered(freshAudio);
        freshAudio.oncanplay = () => captureGermanBuffered(freshAudio);
        freshAudio.onprogress = () => captureGermanBuffered(freshAudio);
        freshAudio.onended = () => stopAll();
        freshAudio.src = audioUrl;
        gerAudio.current = freshAudio;
        freshAudio.load();
        a = freshAudio;
      } else {
        captureGermanBuffered(a);
      }
      german = a;
    }
    // The picture follows the reference (English) timeline; seek into the clip.
    const v = videoRef.current;
    if (v) {
      // English is embedded in the preview MP4 and always shares the picture's
      // timeline. German-only mode deliberately mutes that reference track.
      v.muted = which === 'ger' || engStream == null;
      const loadedClipStart = Number(v.dataset.clipStart);
      if (
        !v.currentSrc
        || !v.src
        || !Number.isFinite(loadedClipStart)
        || Math.abs(loadedClipStart - activeClipStart) > 0.01
      ) {
        setVideoLoading(true);
        setBufferedVideoRanges([]);
        v.src = api.videoClipUrl(path, activeClipStart, activeClipLen, quality, engStream);
        v.dataset.clipStart = String(activeClipStart);
        v.dataset.clipLen = String(activeClipLen);
        v.dataset.previewKey = videoPreviewKey;
        v.load();
      }
      try {
        await Promise.all([
          waitUntilMetadata(v, token),
          german ? waitUntilMetadata(german, token) : Promise.resolve(),
        ]);
        if (token !== playTokenRef.current) return;
        v.currentTime = videoStartAt;
        if (german) german.currentTime = videoStartAt;
      } catch {
        if (token === playTokenRef.current) setPlaying('none');
        return;
      }
      try {
        // Both elements may buffer in parallel, but German audio is not
        // allowed to start until the picture can render from the seek point.
        await Promise.all([waitUntilReady(v, token), german ? waitUntilReady(german, token) : Promise.resolve()]);
        if (token !== playTokenRef.current) return;
        await Promise.all([v.play(), german ? german.play() : Promise.resolve()]);
      } catch {
        if (token === playTokenRef.current) stopAll(true);
        return;
      }
    }
    if (token !== playTokenRef.current) return;
    setPlaying(which);
    // Animate both lane playheads from the seek position while it plays.
    const tick = () => {
      let posSec = startOffset;
      const vv = videoRef.current;
      if (vv && !vv.paused) {
        posSec = startOffset + Math.max(0, vv.currentTime - playbackStartOffsetRef.current);
      }
      else if (gerAudio.current) {
        posSec =
          startOffset
          + Math.max(0, gerAudio.current.currentTime - playbackStartOffsetRef.current);
      }
      const frac = Math.min(1, posSec / windowSec);
      livePosRef.current = frac;
      parkHeads(frac);
      if (frac >= 1) {
        stopAll();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }

  function pauseGermanForVideo() {
    gerAudio.current?.pause();
  }

  function resumeGermanWithVideo() {
    const video = videoRef.current;
    const german = gerAudio.current;
    if (!video || !german || playing === 'none' || playing === 'eng') return;
    if (Math.abs(german.currentTime - video.currentTime) > 0.04) {
      german.currentTime = video.currentTime;
    }
    void german.play().catch(() => {});
  }

  // Set the seek position from a pointer X (relative to the lane), and support
  // click-drag to scrub precisely.
  function seekFromClientX(clientX: number) {
    const canvas = engCanvas.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const activeMode = playing;
    seekFracRef.current = frac;
    livePosRef.current = frac;
    setSeekFrac(frac);
    parkHeads(frac);
    const video = videoRef.current;
    if (video && video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      const loadedStart = Number(video.dataset.clipStart);
      const desired = viewStart + frac * windowSec;
      if (
        Number.isFinite(loadedStart)
        && desired >= loadedStart
        && desired < loadedStart + video.duration
      ) {
        video.currentTime = desired - loadedStart;
      }
    }
    if (activeMode !== 'none') {
      resumeModeRef.current = activeMode;
      void playSection(activeMode);
    }
  }

  function resetSeekToStart() {
    if (playing !== 'none') {
      resumeModeRef.current = playing;
      haltAudioVideo();
      setPlaying('none');
    }
    seekFracRef.current = 0;
    livePosRef.current = 0;
    playbackStartOffsetRef.current = 0;
    setSeekFrac(0);
    parkHeads(0);
  }

  // The English/reference lane scrolls through the movie. Zooming is reserved
  // for the German lane so the two wheel gestures cannot be confused.
  function onWheelPan(e: React.WheelEvent) {
    e.preventDefault();
    resetSeekToStart();
    const delta = Math.sign(e.deltaY || e.deltaX) * Math.max(1, windowSec * 0.15);
    const maxCenter = Math.max(windowSec / 2, duration - windowSec / 2);
    setCenter((value) => Math.max(windowSec / 2, Math.min(maxCenter, value + delta)));
  }

  // Mouse wheel over a lane zooms the time window in/out.
  function onWheelZoom(e: React.WheelEvent) {
    e.preventDefault();
    zoom(e.deltaY < 0 ? 0.8 : 1.25);
  }

  // Keep the playheads parked at the seek position whenever we're not playing.
  useEffect(() => {
    if (playing !== 'none') return;
    parkHeads(seekFrac);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekFrac, canvasW, playing, windowSec, loading]);

  // Keyboard shortcuts: Space = play/pause, +/- = zoom, arrows = pan.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (loading) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoom(0.8);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoom(1.25);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        resetSeekToStart();
        setCenter((c) => Math.max(windowSec / 2, c - windowSec * 0.2));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        resetSeekToStart();
        setCenter((c) => Math.min(duration || c + windowSec, c + windowSec * 0.2));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, playing, windowSec, center, delayMs, duration, engStream, gerStream]);

  async function approve() {
    setBusy('approve');
    try {
      const result = await api.approve(path, {
        delay_ms: delayMs,
        atempo: stretch !== 1 ? stretch : undefined,
        track_index: gerStream,
      });
      toast.success(result.background ? 'Repacking in the background' : 'Approved');
      onClose();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(null);
    }
  }

  const drift = delayMs - savedDelay;

  // Length drift between the reference (HQ) and German audio hints at a
  // frame-rate/speed mismatch (e.g. 25fps PAL vs 23.976) even before aligning.
  const lenDrift = engTrack?.duration != null && gerTrack?.duration != null ? engTrack.duration - gerTrack.duration : null;
  // Prefer the pipeline's measured frame-drift ratio only when the visual
  // matcher was confident. Low-confidence estimates (such as a few ambiguous
  // frames in animation) remain visible as diagnostics but must not become an
  // actionable suggestion.
  const measuredDrift = info?.drift_ratio ?? null;
  const measuredDriftReliable = measuredDrift != null && (info?.sync_confidence ?? 0) >= 0.6;
  const sourceFps = info?.source_fps ?? null;
  const sourceVideoFps = info?.source_video_fps ?? null;
  const referenceFps = info?.reference_fps ?? info?.video_fps ?? null;
  const fpsStretch = sourceVideoFps != null
    && referenceFps != null
    && sourceVideoFps >= 15
    && sourceVideoFps <= 31
    ? referenceFps / sourceVideoFps
    : null;
  const durationStretch = engTrack?.duration && gerTrack?.duration && engTrack.duration > 0 ? gerTrack.duration / engTrack.duration : null;
  const lengthsDiffer = lenDrift != null && Math.abs(lenDrift) > 2;
  const knownDurationStretch = durationStretch != null && [23.976 / 25, 24 / 25, 25 / 23.976, 25 / 24]
    .some((ratio) => Math.abs(durationStretch - ratio) <= 0.003)
    ? durationStretch
    : null;

  async function openReplacement() {
    setReplaceOpen(true);
    setReplaceCandidates([]);
    setReplaceFilters(EMPTY_TORRENT_FILTERS);
    setReplaceLoading(true);
    try {
      const context = torrentContext(entry);
      const result = await api.torrentSearch(context.query, gerTrack?.duration ?? duration ?? null, {
        kind: context.kind,
        seriesTitle: context.seriesTitle,
        season: context.season,
        episode: context.episode,
      });
      setReplaceCandidates(result.candidates);
      setReplaceFilters((current) => ({
        ...current,
        minSeeders: String(result.policy.min_seeders),
        minSizeGib: String(result.policy.min_size_gib),
        maxSizeGib: String(result.policy.max_size_gib),
      }));
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReplaceLoading(false);
    }
  }

  async function searchReviewTorrents() {
    setReplaceLoading(true);
    try {
      const context = torrentContext(entry);
      const result = await api.torrentSearch(context.query, gerTrack?.duration ?? duration ?? null, {
        kind: context.kind,
        seriesTitle: context.seriesTitle,
        season: context.season,
        episode: context.episode,
        minSeeders: nullableNumber(replaceFilters.minSeeders),
        maxSeeders: nullableNumber(replaceFilters.maxSeeders),
        minSizeGib: nullableNumber(replaceFilters.minSizeGib),
        maxSizeGib: nullableNumber(replaceFilters.maxSizeGib),
      });
      setReplaceCandidates(result.candidates);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setReplaceLoading(false);
    }
  }

  async function startReplacement(candidate?: TorrentCandidate, magnet?: string) {
    setBusy('replace');
    try {
      const context = torrentContext(entry);
      await api.replaceTorrent({
        path,
        query: context.query,
        target_runtime_seconds: gerTrack?.duration ?? duration ?? null,
        candidate,
        magnet_uri: magnet || undefined,
        kind: context.kind,
        series_title: context.seriesTitle,
        season: context.season,
        episode: context.episode,
      });
      toast.success(candidate || magnet ? 'Selected torrent is downloading in the background' : 'Automatic torrent replacement started');
      setReplaceOpen(false);
      onClose();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(null);
    }
  }
  const suggestedStretch =
    measuredDriftReliable && measuredDrift != null && Math.abs(measuredDrift - 1) > 0.0005
      ? measuredDrift
      : lengthsDiffer ? knownDurationStretch : null;
  // Flag a real drift: a measured frame-drift, or lengths differing by >2s.
  const driftSuspected =
    (measuredDriftReliable && measuredDrift != null && Math.abs(measuredDrift - 1) > 0.0015) ||
    (lengthsDiffer && durationStretch != null && Math.abs(durationStretch - 1) > 0.001);
  const stretchPct = ((stretch - 1) * 100).toFixed(2);
  function applyStretchInput(value = stretchInput) {
    const parsed = Number(value.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 2) {
      toast.error('Drift factor must be between 0.5 and 2.0');
      setStretchInput(stretch.toFixed(6));
      return;
    }
    const next = +parsed.toFixed(6);
    setStretch(next);
    setStretchInput(next.toFixed(6));
  }
  const trackMeta = (
    t: AudioTrack | null,
    videoFps: number | null | undefined,
    contentFps?: number | null,
  ) => {
    const bits: string[] = [];
    if (t?.codec) bits.push([t.codec.toUpperCase(), t.channels ? `${t.channels}ch` : null].filter(Boolean).join(' '));
    if (t?.sample_rate) bits.push(`${(t.sample_rate / 1000).toFixed(1)} kHz`);
    if (t?.duration != null) bits.push(fmtClockMs(t.duration));
    if (videoFps) bits.push(`${videoFps.toFixed(3)} fps`);
    if (contentFps && (!videoFps || Math.abs(contentFps - videoFps) > 0.01)) {
      bits.push(`really ${contentFps.toFixed(3)} fps`);
    }
    return bits;
  };

  const apply = (value: number) => {
    const next = +value.toFixed(6);
    setStretch(next);
    setStretchInput(next.toFixed(6));
  };
  const signed = (value: number) => (value > 0 ? '+' : '') + value;
  const nudge = (by: number) => (
    <Button key={by} size='sm' variant='ghost' className='px-2 font-mono' onClick={() => setDelayMs((d) => d + by)}>{signed(by)}</Button>
  );
  const waiting = (on: boolean) => on && <span className='pointer-events-none absolute inset-0 flex items-center justify-center'><Spinner /></span>;
  const overview = (lane: 'eng' | 'ger') => (
    <div className='dark relative bg-field-surface text-foreground'>
      <canvas
        ref={lane === 'eng' ? engOverviewCanvas : gerOverviewCanvas}
        width={canvasW}
        height={OVERVIEW_WAVEFORM_HEIGHT}
        onPointerDown={onOverviewPointerDown}
        onPointerMove={onOverviewPointerMove}
        onPointerUp={onOverviewPointerEnd}
        onPointerCancel={onOverviewPointerEnd}
        className='block w-full touch-none cursor-grab active:cursor-grabbing'
        aria-label={`The whole ${lane === 'eng' ? 'English' : 'German'} track; drag the window over it`}
      />
      {waiting(lane === 'eng' ? engOverviewLoading : gerOverviewLoading)}
    </div>
  );

  return (
    <div data-over-page className='fixed inset-0 z-50 flex flex-col bg-card'>
      <header className='flex h-12 shrink-0 items-center gap-3 bg-card pl-2 pr-(--page-gutter)'>
        <Button size='icon' variant='ghost' onClick={onClose} title='Back to the queue' aria-label='Back to the queue'><ArrowLeft /></Button>
        <h2 className='truncate text-14'>{entry.title}</h2>
        {entry.year && <span className='font-mono text-13 text-muted-foreground'>{entry.year}</span>}
        <div className='ml-auto flex shrink-0 items-center gap-2'>
          <Button variant='ghost' onClick={openReplacement} disabled={busy != null} aria-label='Another release for the video'><Download data-icon='inline-start' /> <span className='max-sm:hidden'>Another release</span></Button>
          <Button onClick={approve} disabled={busy === 'approve'}>{busy === 'approve' ? <Spinner className='size-3.5' /> : <Check data-icon='inline-start' />} Approve</Button>
        </div>
      </header>

      {audioPrep && !audioPrep.ready && (
        <div className='relative isolate flex h-8 shrink-0 items-center gap-3 overflow-hidden px-(--page-gutter) font-mono text-13'>
          {audioPrep.error ? <span className='text-warning'>The audio could not be read: {audioPrep.error}</span> : (
            <>
              <span aria-hidden='true' className='absolute inset-y-0 left-0 -z-10 bg-info/16 transition-[width] duration-700' style={{ width: `${audioPrep.percent ?? 0}%` }} />
              <span>Reading the audio once, {formatBytes(info?.size ?? 0)}</span>
              <span className='font-semibold'>{(audioPrep.percent ?? 0).toFixed(0)}%</span>
              {audioPrep.eta != null && <span className='text-muted-foreground'>{Math.max(1, Math.round(audioPrep.eta / 60))} min left</span>}
            </>
          )}
        </div>
      )}

      <Dialog open={replaceOpen} onOpenChange={setReplaceOpen}>
        <DialogContent size='xl' className='max-h-[88vh] max-w-7xl'>
          <DialogHeader><DialogTitle>New video for {entry.title}, German audio kept</DialogTitle></DialogHeader>
          <TorrentPicker
            filters={replaceFilters}
            onChange={setReplaceFilters}
            onSearch={searchReviewTorrents}
            onMagnet={(magnet) => startReplacement(undefined, magnet)}
            onSelect={startReplacement}
            onAuto={() => void startReplacement()}
            candidates={replaceCandidates}
            searching={replaceLoading}
            busy={busy === 'replace'}
          />
        </DialogContent>
      </Dialog>

      {loading ? (
        <div className='flex flex-1 flex-col gap-3 p-(--page-gutter)'><Skeleton className='h-1/3 w-full' /><Skeleton className='h-1/3 w-full' /></div>
      ) : (
        <>
          <div className='flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden'>
            {/* The waveforms: each track whole, then the stretch in view, the two stretches against each other. */}
            <div ref={wrapRef} className='relative order-2 flex min-w-0 flex-col px-(--page-gutter) pb-3 pt-1 max-lg:mx-(--page-gutter) max-lg:px-0 lg:order-1 lg:mx-(--page-gutter) lg:flex-1 lg:overflow-y-auto lg:px-0'>
              <LaneHead name='English' ink='var(--info)'>
                <span className='truncate max-sm:hidden'>{trackMeta(engTrack, info?.video_fps).join(', ')}</span>
                <span className='ml-auto text-foreground'>{fmtClock(viewStart)} – {fmtClock(viewStart + windowSec)}</span>
                <span>of {fmtClock(engOverviewDuration)}</span>
              </LaneHead>
              {overview('eng')}
              <div className='dark relative mt-1.5'>
                <canvas ref={engCanvas} width={canvasW} height={canvasH} onClick={(event) => seekFromClientX(event.clientX)} onWheel={onWheelPan} title='Click to seek, wheel to move' className='block w-full cursor-pointer bg-field-surface' />
                <div ref={engHeadRef} className='pointer-events-none absolute inset-y-0 left-0 z-10 w-0.5 bg-brand' style={{ transform: `translateX(${seekFrac * canvasW}px)` }} />
              </div>
              <div className='dark relative mt-0.5 text-foreground'>
                <canvas ref={gerCanvas} width={canvasW} height={canvasH} onMouseDown={onGerDown} onWheel={onWheelZoom} title='Drag to align, click to seek, wheel to zoom' className='block w-full cursor-ew-resize bg-field-surface' />
                <div ref={gerHeadRef} className='pointer-events-none absolute inset-y-0 left-0 z-10 w-0.5 bg-brand' style={{ transform: `translateX(${seekFrac * canvasW}px)` }} />
                {waiting(gerLoading || (gerStream != null && !gerBuf && audioReady))}
              </div>
              <div className='mt-1.5'>{overview('ger')}</div>
              <LaneHead name='German' ink='var(--foreground)'>
                <span className='truncate max-sm:hidden'>{trackMeta(gerTrack, sourceVideoFps ?? sourceFps, sourceFps).join(', ')}</span>
                <span className='ml-auto flex items-center gap-1.5'><span className='h-3 w-0.5 bg-success' /> start</span>
                <span className='flex items-center gap-1.5'><span className='h-3 w-0.5 bg-destructive' /> end</span>
              </LaneHead>
            </div>

            <aside className='order-1 flex shrink-0 flex-col lg:order-2 lg:w-[clamp(20rem,34vw,42rem)] lg:overflow-y-auto lg:border-l lg:border-border'>
              <div className='dark relative w-full overflow-hidden bg-black text-foreground max-lg:max-h-[38svh]' style={{ aspectRatio: info?.width && info?.height ? `${info.width} / ${info.height}` : '16 / 9' }}>
            <video
              ref={videoRef}
              muted={playing === 'ger' || engStream == null}
              playsInline
              preload='auto'
              onLoadedMetadata={(event) => {
                const media = event.currentTarget;
                setVideoLoading(true);
                const loadedStart = Number(media.dataset.clipStart);
                if (Number.isFinite(loadedStart)) {
                  const loadedLen = Number(media.dataset.clipLen);
                  markVideoClipCached(
                    loadedStart,
                    Number.isFinite(loadedLen) ? loadedLen : media.duration,
                  );
                  media.currentTime = Math.max(0, viewStart - loadedStart);
                }
                captureVideoBuffered(media);
              }}
              onLoadedData={(event) => {
                settleVideoReadiness(event.currentTarget);
              }}
              onCanPlay={(event) => {
                settleVideoReadiness(event.currentTarget);
              }}
              onProgress={(event) => captureVideoBuffered(event.currentTarget)}
              onEmptied={() => setBufferedVideoRanges([])}
              onWaiting={() => {
                setVideoLoading(true);
                pauseGermanForVideo();
              }}
              onSeeking={() => {
                setVideoLoading(true);
                pauseGermanForVideo();
              }}
              onPlaying={() => {
                setVideoLoading(false);
                resumeGermanWithVideo();
              }}
              onEnded={() => stopAll()}
              onSeeked={(event) => {
                settleVideoReadiness(event.currentTarget);
                resumeGermanWithVideo();
              }}
              onError={(event) => {
                setVideoLoading(true);
                setBufferedVideoRanges([]);
                retryVideoPreview(event.currentTarget);
              }}
              className='h-full w-full object-contain'
            />
                {waiting(videoLoading)}
              </div>
              <dl className='px-(--page-gutter) py-2 max-lg:hidden'>
                <Fact label='Delay' tone={drift !== 0 ? 'text-warning' : undefined}>{signed(delayMs)} ms{drift !== 0 && `, ${signed(drift)} not saved`}</Fact>
                <Fact label='Drift' tone={driftSuspected && stretch === 1 ? 'text-warning' : undefined}>{stretch === 1 ? 'none set' : `×${stretch.toFixed(6)}, ${stretch >= 1 ? '+' : ''}${stretchPct}%`}</Fact>
                {lenDrift != null && <Fact label='German against English' tone={Math.abs(lenDrift) > 1 ? 'text-warning' : undefined}>{lenDrift > 0 ? `${lenDrift.toFixed(2)} s shorter` : `${Math.abs(lenDrift).toFixed(2)} s longer`}</Fact>}
                {measuredDrift != null && <Fact label='Measured on the picture' tone={measuredDriftReliable ? undefined : 'text-muted-foreground'}>×{measuredDrift.toFixed(4)}{!measuredDriftReliable && ', too unsure'}</Fact>}
                {knownDurationStretch != null && <Fact label='A known frame rate change'>×{knownDurationStretch.toFixed(4)}</Fact>}
                {driftSuspected && !measuredDriftReliable && knownDurationStretch == null && <Fact label='German track' tone='text-warning'>may be incomplete</Fact>}
                {gerStream == null && <Fact label='German track' tone='text-destructive'>none found</Fact>}
                {engStream == null && <Fact label='English track' tone='text-destructive'>none found</Fact>}
                <Fact label='File'>{formatBytes(entry.size ?? info?.size ?? 0)}</Fact>
                {entry.torrent_source_title && <Fact label='Release'><span title={entry.torrent_source_title}>{entry.torrent_source_title}</span></Fact>}
                <Fact label={`Ready, ${readinessLabel === 'both' ? 'both tracks' : readinessLabel}`}>
                  <span className='inline-flex items-center gap-3'>
                    <span className='flex items-center gap-1.5' title='Clips kept on the server'><span className='size-2 bg-foreground/25' /> on bankai</span>
                    <span className='flex items-center gap-1.5' title='Loaded in this browser'><span className='size-2 bg-foreground/50' /> here</span>
                  </span>
                </Fact>
              </dl>
            </aside>
          </div>

          <div className='flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border bg-card px-(--page-gutter) py-2'>
            <BarGroup>
              {playing !== 'none' ? (
                <Button size='sm' variant='secondary' className='min-w-28' onClick={pauseAt} title='Space'><Pause data-icon='inline-start' /> {playing === 'eng' ? 'English' : playing === 'ger' ? 'German' : 'Both'}</Button>
              ) : (
                <>
                  <Button size='sm' variant='secondary' onClick={() => playSection('both')} title='Space'><Play data-icon='inline-start' /> Both</Button>
                  <Button size='sm' variant='ghost' onClick={() => playSection('eng')}>English</Button>
                  <Button size='sm' variant='ghost' onClick={() => playSection('ger')}>German</Button>
                </>
              )}
            </BarGroup>

            <BarGroup label='Delay'>
              {[-100, -10, -1].map(nudge)}
              <span className={cn('min-w-24 text-center font-display text-20 tabular-nums', drift !== 0 && 'text-warning')}>{signed(delayMs)}<span className='ml-1 text-12 text-muted-foreground'>ms</span></span>
              {[1, 10, 100].map(nudge)}
              {drift !== 0 && <Button size='icon-sm' variant='ghost' onClick={() => setDelayMs(savedDelay)} aria-label='Back to the saved delay' title={`Back to ${signed(savedDelay)} ms`}><RotateCcw /></Button>}
            </BarGroup>

            <BarGroup label='Drift'>
              <Input
                value={stretchInput}
                onChange={(event) => setStretchInput(event.target.value)}
                onBlur={() => applyStretchInput()}
                onKeyDown={(event) => { if (event.key === 'Enter') applyStretchInput(); }}
                inputMode='decimal'
                size='sm'
                className={cn('w-24 font-mono', stretch !== 1 && 'text-warning')}
                aria-label='German audio drift factor'
              />
              {suggestedStretch != null && Math.abs(suggestedStretch - 1) > 0.0005 && Math.abs(suggestedStretch - stretch) > 0.000001 && (
                <Button size='sm' variant='secondary' className='font-mono' onClick={() => apply(suggestedStretch)}>Take ×{suggestedStretch.toFixed(4)}</Button>
              )}
              {fpsStretch != null && Math.abs(fpsStretch - 1) > 0.0005 && (
                <Button size='sm' variant='ghost' className='font-mono' title='From the frame rates the files state, which can be wrong: listen before approving' onClick={() => apply(fpsStretch)}>
                  {referenceFps?.toFixed(3)} ÷ {sourceVideoFps?.toFixed(3)}
                </Button>
              )}
              {stretch !== 1 && <Button size='icon-sm' variant='ghost' onClick={() => apply(1)} aria-label='No drift' title='No drift'><RotateCcw /></Button>}
            </BarGroup>

            <BarGroup className='lg:ml-auto'>
              <Button size='icon-sm' variant='ghost' onClick={() => zoom(2)} title='Zoom out (-)' aria-label='Zoom out'><Minus /></Button>
              <span className='w-16 text-center font-mono text-13'>{windowSec >= 60 ? `${(windowSec / 60).toFixed(1)} min` : `${+windowSec.toFixed(1)} s`}</span>
              <Button size='icon-sm' variant='ghost' onClick={() => zoom(0.5)} title='Zoom in (+)' aria-label='Zoom in'><Plus /></Button>
              <Popover>
                <PopoverTrigger render={<Button size='icon-sm' variant='ghost' aria-label='Height and picture quality' title='Height and picture quality' />}><SlidersHorizontal /></PopoverTrigger>
                <PopoverContent align='end' side='top' className='flex w-72 flex-col gap-4 text-13'>
                  <div className='flex items-center gap-3'>
                    <span className='w-14 shrink-0 text-muted-foreground'>Height</span>
                    <Slider value={canvasH} min={100} max={640} step={20} onValueChange={(value) => chooseHeight(value)} thumbLabels={['Height of the waveforms']} />
                    <span className='w-8 text-right font-mono'>{canvasH}</span>
                  </div>
                  <div className='flex items-center gap-3'>
                    <span className='w-14 shrink-0 text-muted-foreground'>Picture</span>
                    <ToggleGroup aria-label='Video preview quality' value={[String(quality)]} onValueChange={(values) => values[0] && setQuality(Number(values[0]))}>
                      {QUALITY_ITEMS.map((item) => <ToggleGroupItem key={item.value} value={item.value}>{item.label}</ToggleGroupItem>)}
                    </ToggleGroup>
                  </div>
                </PopoverContent>
              </Popover>
            </BarGroup>
          </div>
        </>
      )}
    </div>
  );
}
