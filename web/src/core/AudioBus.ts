/**
 * Процедурный звук на WebAudio: ни одного файла в бандле.
 * Для AI Studio это важно — проект остаётся однофайловым и грузится мгновенно.
 */
export class AudioBus {
  private ac?: AudioContext;
  private master?: GainNode;
  muted = false;

  /** Обязательно вызвать из обработчика пользовательского жеста. */
  unlock() {
    this.resumeMusic();
    if (this.ac) { void this.ac.resume().catch(() => {}); return; }
    const AC = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!AC) return;
    try {
      this.ac = new AC();
      this.master = this.ac.createGain();
      this.master.gain.value = 0.35;
      this.master.connect(this.ac.destination);
    } catch { this.ac = undefined; this.master = undefined; }
  }

  private env(type: OscillatorType, f0: number, f1: number, dur: number, vol: number) {
    if (!this.ac || !this.master || this.muted) return;
    const t = this.ac.currentTime;
    const osc = this.ac.createOscillator();
    const g = this.ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(f1, 1), t + dur);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  /** Шум с полосовым фильтром, частота которого плавно едет от f0 к f1. */
  private sweep(dur: number, vol: number, f0: number, f1: number) {
    if (!this.ac || !this.master || this.muted) return;
    const t = this.ac.currentTime;
    const len = Math.floor(this.ac.sampleRate * dur);
    const buf = this.ac.createBuffer(1, len, this.ac.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ac.createBufferSource();
    src.buffer = buf;
    const bp = this.ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = this.ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + dur * 0.25);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(this.master);
    src.start(t);
  }

  private noise(dur: number, vol: number, cutoff: number) {
    if (!this.ac || !this.master || this.muted) return;
    const t = this.ac.currentTime;
    const len = Math.floor(this.ac.sampleRate * dur);
    const buf = this.ac.createBuffer(1, len, this.ac.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = this.ac.createBufferSource();
    src.buffer = buf;
    const lp = this.ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = cutoff;
    const g = this.ac.createGain();
    g.gain.value = vol;
    src.connect(lp).connect(g).connect(this.master);
    src.start(t);
  }

  /** Приложение свернули — звук не должен доигрывать в фоне. */
  suspend() {
    void this.ac?.suspend().catch(() => {});
    this.track?.pause();
  }

  // ---------------- музыка ----------------
  //
  // Треки лежат отдельными файлами рядом со страницей (music/<имя>.mp3) и
  // играются обычным <audio>: декодировать минуты музыки в память через
  // WebAudio на телефоне дорого и незачем.
  musicOn = true;
  private track: HTMLAudioElement | null = null;
  private trackName = '';
  private level = 1;
  private static readonly MUSIC_VOLUME = 0.32;

  /** Включить трек по имени (или '' — тишина). Тот же трек не перезапускается. */
  music(name: string) {
    if (name === this.trackName) { this.resumeMusic(); return; }
    this.trackName = name;
    const old = this.track;
    this.track = null;
    if (old) { old.pause(); old.src = ''; }
    if (!name) return;
    const el = new Audio(`music/${name}.mp3`);
    el.loop = true;
    el.preload = 'metadata';
    this.track = el;
    this.applyMusicVolume();
    this.resumeMusic();
  }

  /** 1 — в полный голос, меньше — приглушить (пауза, экран итога). */
  musicLevel(level: number) {
    if (level === this.level) return;
    this.level = level;
    this.applyMusicVolume();
  }

  setMusicOn(on: boolean) {
    this.musicOn = on;
    if (on) this.resumeMusic(); else this.track?.pause();
  }

  private applyMusicVolume() {
    if (this.track) this.track.volume = AudioBus.MUSIC_VOLUME * this.level;
  }

  private resumeMusic() {
    if (!this.track || !this.musicOn || !this.track.paused) return;
    // До первого касания браузер может запретить автозапуск — тогда
    // попробуем ещё раз из unlock().
    void this.track.play().catch(() => {});
  }

  /** Выстрел: у каждого оружия свой голос — хлопок, удар в грудь и хвост. */
  gun(kind: string) {
    switch (kind) {
      case 'gun_double':  // двустволка: тяжёлый раскат
        this.noise(0.5, 0.55, 1100); this.noise(0.09, 0.4, 5000); this.env('sine', 120, 32, 0.34, 0.5); break;
      case 'gun_rifle':   // винтовка: сухой треск и долгое эхо
        this.noise(0.07, 0.55, 8000); this.env('square', 1500, 180, 0.05, 0.16);
        this.env('sine', 190, 50, 0.16, 0.34); this.noise(0.7, 0.14, 700); break;
      case 'gun_smg':     // автомат: короткий отрывистый стук
        this.noise(0.07, 0.34, 3600); this.env('triangle', 320, 90, 0.07, 0.3); break;
      case 'gun_mini':    // миниган: частый низкий рокот
        this.noise(0.045, 0.26, 2600); this.env('sawtooth', 170, 70, 0.05, 0.2); break;
      default:            // пистолет: короткий звонкий хлопок
        this.noise(0.1, 0.36, 4200); this.env('square', 700, 150, 0.06, 0.14); this.env('sine', 210, 70, 0.1, 0.26);
    }
  }
  shot()      { this.env('square', 880, 120, 0.09, 0.25); this.noise(0.08, 0.2, 2400); }
  hit()       { this.env('triangle', 520, 180, 0.16, 0.3); }
  explode()   { this.noise(0.45, 0.45, 900); this.env('sawtooth', 160, 40, 0.4, 0.25); }
  pickup()    { this.env('sine', 660, 1320, 0.14, 0.22); }
  /** Форсаж: шипящий «вжух» — шум через полосовой фильтр, уходящий вверх. */
  boost()     { this.sweep(0.5, 0.22, 500, 3200); this.env('sine', 240, 620, 0.35, 0.07); }
  /** Заклинание: мягкий восходящий аккорд. */
  cast()      { this.env('triangle', 330, 660, 0.25, 0.14); this.env('sine', 495, 990, 0.3, 0.1); }
  fail()      { this.env('sawtooth', 300, 60, 0.7, 0.3); }
  tick()      { this.env('square', 1400, 1400, 0.03, 0.1); }
  /** Отсчёт: низкий «пип» на цифрах, высокий — на старте. */
  beep(high = false) { this.env('sine', high ? 1175 : 587, high ? 1175 : 587, high ? 0.32 : 0.12, 0.22); }
  bounce(pitch = 1) { this.env('triangle', 330 * pitch, 240 * pitch, 0.07, 0.22); }
  thud()      { this.env('sine', 150, 55, 0.14, 0.4); }
  thrust()    { this.noise(0.09, 0.1, 520); }
  /** Победный аккорд: три ноты подряд. */
  win() {
    this.env('sine', 523, 523, 0.16, 0.2);
    setTimeout(() => this.env('sine', 659, 659, 0.16, 0.2), 90);
    setTimeout(() => this.env('sine', 784, 1568, 0.4, 0.22), 180);
  }
}
