# Как получить APK

## Вариант 1 — GitHub Actions (ничего ставить не нужно)

1. Запушить репозиторий на GitHub.
2. Actions → **S Pen Arcade APK** → **Run workflow**.
3. Через ~4 минуты скачать `spen-arcade-apk` из артефактов сборки.
4. Перекинуть `.apk` на телефон и установить (потребуется разрешить
   установку из неизвестных источников).

APK подписан debug-ключом — для личной установки этого достаточно,
для публикации в Play нужен свой keystore.

## Вариант 2 — локально

Нужны JDK 17 и Android SDK (проще всего — Android Studio).

```bash
cd web
npm ci && npm run build          # соберёт dist/index.html (~130 КБ)

cd ../android
./gradlew assembleRelease
# app/build/outputs/apk/release/app-release.apk
```

Gradle сам копирует веб-сборку в assets и остановится с внятной ошибкой,
если её забыли собрать.

## Про Samsung S Pen SDK

**Скачивать ничего не нужно** — SDK лежит в `app/libs/` (см. README там же).
Samsung не публикует его в Maven, поэтому JAR-ы коммитятся вместе с проектом.

Два режима наклона работают одновременно и дополняют друг друга:

| Режим | Источник | Когда работает |
|---|---|---|
| **Air Actions** | `AirMotionEvent` из SDK | перо где угодно в воздухе; только дельты угла |
| **Hover-наклон** | `MotionEvent.AXIS_TILT` | перо в пределах ~1.5 см над экраном; абсолютный угол |

Второй заодно гасит дрейф первого: у гироскопа в пере нет понятия «ноль»,
и без периодической коррекции виртуальный угол уплывает.

Устройства с Air Actions: Galaxy Note10/20, S21 Ultra и новее, Z Fold3+,
Tab S6+ и новее. На остальных `isFeatureEnabled` вернёт `false`, и игра
сама останется на hover-наклоне — APK от этого не ломается.

### Два подвоха SDK, на которые легко наступить

1. `connect()` принимает **только Activity-контекст**. С application-контекстом
   SDK бросает исключение («Activity context is only allowed»).
2. SDK биндится к сервису пакета `com.samsung.android.service.aircommand`
   явным `ComponentName`. На Android 11+ package visibility скрывает чужие
   пакеты, поэтому в манифесте обязателен блок `<queries>` — без него
   `bindService()` просто не находит сервис, без внятной ошибки.

## Отладка ввода

В debug-сборке включена WebView-отладка: `chrome://inspect` на десктопе,
телефон по USB. В хабе внизу подписан активный источник ввода
(`S Pen (SDK)` / `стилус (PointerEvent)` / `гироскоп` / `мышь`) — это первое,
что стоит смотреть, если управление ведёт себя не так.

## Публикация в Google Play

В артефактах сборки лежит и `spen-arcade-aab` — формат, который принимает Play.

1. **Ключ подписи.** Один раз создать keystore:
   ```bash
   keytool -genkeypair -v -keystore upload.jks -keyalg RSA -keysize 2048 \
     -validity 10000 -alias upload
   base64 -w0 upload.jks   # эту строку — в секрет KEYSTORE_BASE64
   ```
   В настройках репозитория (Settings → Secrets → Actions) завести
   `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`.
   Без них сборка подписывается debug-ключом, и Play её не примет.
2. **Карточка приложения.** Иконка 512×512 — `store/icon-512.png`
   (исходник `store/icon.svg`). Нужны ещё скриншоты, описание и ссылка
   на политику конфиденциальности.
3. **Версия.** Перед каждой загрузкой увеличивать `versionCode`
   в `app/build.gradle.kts`.

## Google Play Игры: лидеры и облачное сохранение

Код уже в приложении (`PlayGamesBridge.kt`), но выключен, пока в
`app/src/main/res/values/games-ids.xml` стоят заглушки. Чтобы включить:

1. Play Console → приложение → **Play Games Services** → создать проект,
   привязать приложение (понадобится SHA-1 ключа подписи).
2. Включить **Saved Games** — туда пишется прогресс.
3. Создать таблицы лидеров (по одной на мини-игру, «больше — лучше»).
4. Вписать в `games-ids.xml` ID проекта (`game_services_project_id`)
   и ID таблиц (`leaderboard_sky`, `leaderboard_race`, …).

После этого кнопка «лидеры» на главном экране открывает таблицы Play Игр,
рекорды уходят туда после каждого раунда, а рекорды, монеты и покупки
сохраняются в облаке и подтягиваются при переустановке.
