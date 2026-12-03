import { BaseComponent } from '../base/BaseComponent.js';
import { DARK_MODE, LIGHT_MODE, getWaveformColors } from '../utils/waveformColors.js';
import { toFileUrl } from '../utils/fileUrl.js';
import { float64WavToFloat32 } from '../utils/float64Wav.js';
import { TerminalLogger } from '../infrastructure/TerminalLogger.js';

// Tailwind's dark-mode class, toggled on <html> by SystemThemeWatcher.
const DARK_THEME_CLASS = 'dark';

/**
 * Reusable waveform preview built on the third-party WaveformPlayer.
 *
 * Encapsulates:
 *   - Player create / loadTrack / destroy lifecycle
 *   - Suppression of WaveformPlayer's unconditional auto-play in loadTrack()
 *   - file:// URL conversion for absolute paths (via utils/fileUrl.js)
 *   - In-place theme repaint on `dissonance:theme` event (the player and
 *     its audio element are kept, so playback is never interrupted)
 *   - Audio play/pause/ended event forwarding via onPlaybackStateChange
 *   - A 32-bit float stand-in for a 64-bit float WAV, which Chromium can't
 *     play or decode (ui#110); built only once the audio element fails
 *
 * Used by AnalyzeView (one instance) and CompareView (two instances).
 * Player errors are logged (through the preload bridge when present) and
 * never thrown: a broken preview must not break the screen around it.
 */
export class WaveformPreview extends BaseComponent {
  constructor({
    containerEl,
    height = 164,
    onPlaybackStateChange = null,
    logger = new TerminalLogger(globalThis.window?.dissonance),
  } = {}) {
    super();
    this.logger = logger;
    this.containerEl = containerEl;
    this.height = height;
    this._onPlaybackStateChange = onPlaybackStateChange;

    this._player = null;
    this._currentFilePath = null;
    this._themeMode = null;
    this._listenersAttachedTo = null; // HTMLAudioElement we last wired
    this._removeAudioListeners = null;
    this._removeErrorListener = null;
    this._convertedUrl = null; // blob: URL of the 32-bit stand-in, if any

    this._onThemeChanged = this._onThemeChanged.bind(this);
  }

  mount() {
    super.mount();
    this.track(() => this.clear());
    this.listen(window, 'dissonance:theme', this._onThemeChanged);
  }

  /** Register / replace the play/pause/ended forwarding callback. */
  setOnPlaybackStateChange(cb) {
    this._onPlaybackStateChange = cb;
    this._attachAudioListeners(); // wire to current player if any
  }

  /**
   * Load a file into the preview. Switching from one file to another reuses
   * the player to avoid re-parsing / visual flash. The first-load and the
   * loadTrack path both stay paused (no auto-play).
   */
  setFile(filePath) {
    if (!this.containerEl) return;
    if (!filePath) {
      this._currentFilePath = null;
      this.clear();
      return;
    }
    this._currentFilePath = filePath;
    this._revokeConvertedUrl();

    const url = toFileUrl(filePath);
    if (!url) {
      this.clear();
      return;
    }

    // Reuse existing player when possible — preserves waveform state.
    if (this._player?.loadTrack) {
      this._loadTrackPaused(url);
      return;
    }

    this.clear();

    const WaveformPlayer = window.WaveformPlayer;
    if (typeof WaveformPlayer !== 'function') return;

    this.containerEl.innerHTML = '';
    this._player = new WaveformPlayer(this.containerEl, {
      url,
      autoplay: false,
      waveformStyle: 'mirror',
      height: this.height,
      // Default is 200; bumping to 400 gives a denser, smoother-looking
      // waveform on wider displays without noticeable cost on small files.
      samples: 400,
      showInfo: false,
      showTime: false,
      showBPM: false,
      showPlaybackSpeed: false,
      showHoverTime: true,
      ...getWaveformColors(this._themeMode ?? WaveformPreview._readDocumentThemeMode()),
    });

    // Wire audio event listeners to the new audio element. The same element
    // is reused across loadTrack() calls and theme changes, so this is only
    // needed once per fresh player.
    this._attachAudioListeners();
    this._attachErrorListener();

    // The library only ships click-to-seek; add drag-to-scrub on top so
    // users can hold and drag the playhead to land precisely where they want.
    this._attachDragScrub();
  }

  /**
   * loadTrack() unconditionally calls play() at the end; replace play with a
   * no-op for the duration of the call, then restore.
   */
  _loadTrackPaused(url) {
    const player = this._player;
    const originalPlay = player.play.bind(player);
    player.play = () => Promise.resolve();
    player.loadTrack(url).finally(() => {
      player.play = originalPlay;
    });
  }

  pause() {
    try {
      this._player?.pause?.();
    } catch (e) {
      this._logError('pause the player', e);
    }
  }

  clear() {
    this._detachAudioListeners();
    this._detachErrorListener();
    this._revokeConvertedUrl();
    this._detachDragScrub();
    try {
      this._player?.pause?.();
      this._player?.destroy?.();
    } catch (e) {
      this._logError('destroy the player', e);
    }
    this._player = null;
    if (this.containerEl) this.containerEl.innerHTML = '';
  }

  get isPlaying() {
    return !!this._player?.isPlaying;
  }

  _attachAudioListeners() {
    const audio = this._player?.audio;
    if (!audio || !this._onPlaybackStateChange) return;
    if (this._listenersAttachedTo === audio) return; // already wired

    this._detachAudioListeners();
    this._listenersAttachedTo = audio;

    const fire = () => this._onPlaybackStateChange(this.isPlaying);
    audio.addEventListener('play', fire);
    audio.addEventListener('pause', fire);
    audio.addEventListener('ended', fire);

    this._removeAudioListeners = () => {
      audio.removeEventListener('play', fire);
      audio.removeEventListener('pause', fire);
      audio.removeEventListener('ended', fire);
    };
  }

  /** Once per player: its audio element is reused across loadTrack() calls. */
  _attachErrorListener() {
    const audio = this._player?.audio;
    if (!audio) return;
    const onError = () => this._previewAsFloat32();
    audio.addEventListener('error', onError);
    this._removeErrorListener = () => audio.removeEventListener('error', onError);
  }

  _detachErrorListener() {
    this._removeErrorListener?.();
    this._removeErrorListener = null;
  }

  /**
   * The audio element could not open the file: if it is a 64-bit float WAV,
   * load a 32-bit float copy instead. Any other file is left as it is.
   */
  async _previewAsFloat32() {
    const filePath = this._currentFilePath;
    if (!filePath || this._convertedUrl) return;
    try {
      const response = await fetch(toFileUrl(filePath));
      const converted = float64WavToFloat32(await response.arrayBuffer());
      // The user may have moved on to another file meanwhile.
      if (!converted || filePath !== this._currentFilePath || !this._player) return;
      this._convertedUrl = URL.createObjectURL(new Blob([converted], { type: 'audio/wav' }));
      this._loadTrackPaused(this._convertedUrl);
    } catch (e) {
      this._logError('convert the 64-bit float file for preview', e);
    }
  }

  _revokeConvertedUrl() {
    if (this._convertedUrl) URL.revokeObjectURL(this._convertedUrl);
    this._convertedUrl = null;
  }

  _detachAudioListeners() {
    try {
      this._removeAudioListeners?.();
    } catch (e) {
      this._logError('detach the audio listeners', e);
    }
    this._removeAudioListeners = null;
    this._listenersAttachedTo = null;
  }

  /**
   * Hold + drag on the waveform canvas to scrub through the track. The
   * library only ships click-to-seek, so we listen for pointerdown on the
   * canvas and then mirror pointermove on the window (so dragging keeps
   * working even if the cursor leaves the canvas). Pointer-up anywhere
   * ends the drag.
   */
  _attachDragScrub() {
    const canvas = this._player?.canvas;
    if (!canvas || this._dragAttachedTo === canvas) return;
    this._detachDragScrub();
    this._dragAttachedTo = canvas;

    let dragging = false;

    const seekFrom = (clientX) => {
      const player = this._player;
      if (!player?.audio?.duration) return;
      const rect = canvas.getBoundingClientRect();
      const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      player.seekToPercent?.(pct);
    };

    const onDown = (e) => {
      // Left mouse / primary touch only.
      if (e.button !== undefined && e.button !== 0) return;
      dragging = true;
      seekFrom(e.clientX);
      // Prevent text/canvas selection while dragging.
      e.preventDefault();
    };
    const onMove = (e) => {
      if (dragging) seekFrom(e.clientX);
    };
    const onUp = () => {
      dragging = false;
    };

    canvas.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);

    this._removeDragScrub = () => {
      canvas.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }

  _detachDragScrub() {
    try {
      this._removeDragScrub?.();
    } catch (e) {
      this._logError('detach drag-to-scrub', e);
    }
    this._removeDragScrub = null;
    this._dragAttachedTo = null;
  }

  _onThemeChanged(e) {
    const mode = e?.detail?.mode ? String(e.detail.mode) : null;
    if (!mode || mode === this._themeMode) return;
    this._themeMode = mode;
    this._repaintPlayer(getWaveformColors(mode));
  }

  /**
   * Apply new colours to the live player and redraw its canvas. Rebuilding
   * the player instead would create a new audio element and re-decode the
   * whole file — a visible freeze, and playback restarting.
   */
  _repaintPlayer(colors) {
    const player = this._player;
    if (!player) return;
    try {
      player.options = { ...player.options, ...colors };
      const buttonStyle = player.playBtn?.style;
      if (buttonStyle) {
        buttonStyle.borderColor = colors.buttonColor;
        buttonStyle.color = colors.buttonColor;
      }
      player.drawWaveform?.();
    } catch (e) {
      this._logError('repaint the waveform', e);
    }
  }

  _logError(action, error) {
    this.logger.error(`Waveform preview: could not ${action}: ${error}`);
  }

  /** Fallback for a player created before the first theme event arrived. */
  static _readDocumentThemeMode() {
    const isDark = !!globalThis.document?.documentElement?.classList?.contains(DARK_THEME_CLASS);
    return isDark ? DARK_MODE : LIGHT_MODE;
  }
}
