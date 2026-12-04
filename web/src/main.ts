import { Engine } from './core/Engine';
import { Renderer } from './core/Renderer';
import { AudioBus } from './core/AudioBus';
import { PenInput } from './input/PenInput';
import { Title } from './games/Title';
import { Hub } from './games/Hub';
import { SkyDrifter } from './games/SkyDrifter';
import { TiltRacer } from './games/TiltRacer';
import { BirdHunt } from './games/BirdHunt';
import { InkRunes } from './games/InkRunes';
import { MarbleMaze } from './games/MarbleMaze';
import { NeonBlocks } from './games/NeonBlocks';
import { MoonCourier } from './games/MoonCourier';
import { Shoal } from './games/Shoal';
import { Echo } from './games/Echo';
import { Inlay } from './games/Inlay';
import { Regatta } from './games/Regatta';

const canvas = document.getElementById('game') as HTMLCanvasElement;

const renderer = new Renderer(canvas);
const audio = new AudioBus();
const input = new PenInput(canvas);

const engine = new Engine(input, renderer, audio)
  .register(new Title())
  .register(new Hub())
  .register(new SkyDrifter())
  .register(new TiltRacer())
  .register(new BirdHunt())
  .register(new InkRunes())
  .register(new MarbleMaze())
  .register(new NeonBlocks())
  .register(new MoonCourier())
  .register(new Shoal())
  .register(new Echo())
  .register(new Inlay())
  .register(new Regatta());

/**
 * WebAudio и DeviceOrientation в вебе разрешено включать только из
 * пользовательского жеста. Отдельной HTML-заставки для этого больше нет:
 * звук «просыпается» от первого же касания или клавиши на главном экране.
 */
const wake = () => {
  audio.unlock();
  void input.enableGyro();
  removeEventListener('pointerdown', wake, true);
  removeEventListener('keydown', wake, true);
};
addEventListener('pointerdown', wake, true);
addEventListener('keydown', wake, true);
// Кнопка стилуса жестом для браузера не считается, но в Android-оболочке
// автозапуск звука разрешён — пробуем сразу.
audio.unlock();

input.calibrate();
// Для отладки: index.html#scene=hunt открывает сцену сразу, минуя меню.
const wanted = /scene=(\w+)/.exec(location.hash)?.[1];
try { engine.start(wanted ?? 'title'); } catch { engine.start('title'); }

// Сворачивание: цикл останавливается, игра встаёт на паузу; при возврате
// цикл запускается снова (накопитель кадров при этом сбрасывается).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { engine.suspend(); audio.suspend(); }
  else { audio.unlock(); engine.resume(); }
});
