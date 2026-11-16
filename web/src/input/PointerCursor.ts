import { OneEuroFilter } from './OneEuroFilter';
import { clamp } from '../core/math';

/**
 * Экранный курсор, который ведут относительными дельтами пера.
 *
 * Дельты гироскопа дрожат, а интегрирование дрожь не убирает — прицел
 * «дышит» на несколько пикселей даже в неподвижной руке. Поэтому сырая
 * позиция копится отдельно, а наружу отдаётся прогнанная через One Euro:
 * в покое курсор стоит как вкопанный, на резком движении фильтр
 * отпускает и лага нет.
 */
export class PointerCursor {
  /** Сглаженная позиция — её и надо рисовать и использовать. */
  x = 0;
  y = 0;
  private rawX = 0;
  private rawY = 0;
  private fx = new OneEuroFilter(3.0, 0.04);
  private fy = new OneEuroFilter(3.0, 0.04);

  reset(x: number, y: number) {
    this.rawX = this.x = x;
    this.rawY = this.y = y;
    this.fx.reset(x);
    this.fy.reset(y);
  }

  /** Сдвиг на (dx, dy) пикселей с упором в границы. */
  move(dx: number, dy: number, dt: number, minX: number, minY: number, maxX: number, maxY: number) {
    this.rawX = clamp(this.rawX + dx, minX, maxX);
    this.rawY = clamp(this.rawY + dy, minY, maxY);
    this.x = this.fx.filter(this.rawX, dt);
    this.y = this.fy.filter(this.rawY, dt);
  }

  /** Абсолютная наводка (перо у самого экрана). */
  follow(x: number, y: number, dt: number) {
    this.rawX = x;
    this.rawY = y;
    this.x = this.fx.filter(x, dt);
    this.y = this.fy.filter(y, dt);
  }
}
