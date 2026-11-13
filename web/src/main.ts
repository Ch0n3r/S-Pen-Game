import { Engine } from './core/Engine';
import { Renderer } from './core/Renderer';
import { AudioBus } from './core/AudioBus';
import { PenInput } from './input/PenInput';
import { Hub } from './games/Hub';
import { SkyDrifter } from './games/SkyDrifter';
import { TiltRacer } from './games/TiltRacer';
import { BirdHunt } from './games/BirdHunt';
import { InkRunes } from './games/InkRunes';
import { MarbleMaze } from './games/MarbleMaze';
import { NeonBlocks } from './games/NeonBlocks';
import { MoonCourier } from './games/MoonCourier';
import { Calibrate } from './games/Calibrate';
import { Shop } from './games/Shop';

const canvas = document.getElementById('game') as HTMLCanvasElement;
const gate = document.getElementById('gate') as HTMLDivElement;
const startBtn = document.getElementById('start') as HTMLButtonElement;

const renderer = new Renderer(canvas);
const audio = new AudioBus();
const input = new PenInput(canvas);

const engine = new Engine(input, renderer, audio)
  .register(new Hub())
  .register(new SkyDrifter())
  .register(new TiltRacer())
  .register(new BirdHunt())
  .register(new InkRunes())
  .register(new MarbleMaze())
  .register(new NeonBlocks())
  .register(new MoonCourier())
  .register(new Shop())
  .register(new Calibrate());

/**
 * Стартовый экран обязателен: WebAudio и DeviceOrientation в вебе
 * разрешено включать только из пользовательского жеста.
 */
startBtn.addEventListener('click', async () => {
  audio.unlock();
  await input.enableGyro();
  input.calibrate();
  gate.style.display = 'none';
  // Для отладки: index.html#scene=hunt открывает сцену сразу, минуя меню.
  const wanted = /scene=(\w+)/.exec(location.hash)?.[1];
  try { engine.start(wanted ?? 'hub'); } catch { engine.start('hub'); }
}, { once: true });

// Сворачивание: цикл останавливается, игра встаёт на паузу; при возврате
// цикл запускается снова (накопитель кадров при этом сбрасывается).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { engine.suspend(); audio.suspend(); }
  else { audio.unlock(); engine.resume(); }
});
