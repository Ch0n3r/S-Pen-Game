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

Три режима ввода в играх устроены по-разному:

| Режим | Источник на Android | Нужен ли BLE / SDK |
|---|---|---|
| **В воздухе** (`air`) | `AirMotionEvent` (нормир. дельты `[-1; 1]`, не градусы) + hover `MotionEvent.AXIS_TILT` | BLE нужен для `AirMotionEvent` и кнопки; без него `air` работает на hover-наклоне |
| **Над экраном** (`hover`) | `MotionEvent` дигитайзера (`TOOL_TYPE_STYLUS`, `hover`/`contact`, `AXIS_DISTANCE`) | **Не нужен** |
| **На стекле** (`ink`) | WebView DOM `PointerEvent` (нативные слушатели не перехватывают поток) | **Не нужен** |

В `air`-играх hover-наклон гасит дрейф гироскопа: у пера в воздухе нет
«нуля», и без периодической коррекции виртуальный угол уплывает.

Поддержка Air Actions проверяется в рантайме через
`SpenRemote.isFeatureEnabled(SpenRemote.FEATURE_TYPE_AIR_MOTION)` и
результат `connect()`. Если Air Actions недоступны или перо не
подключено по BLE, `air`-игры переходят на hover-наклон, а игры
«Над экраном» и «На стекле» продолжают работать напрямую от дигитайзера.

Факт касания (`ink`) определяется реальным контактом (`contact` /
DOM-событием), а не боковой кнопкой, давлением или высотой над экраном:
`pressure` и `AXIS_DISTANCE` никогда не используются как пороги и влияют
только на визуал.

Документация по используемым API:
- [Samsung S Pen Remote SDK](https://developer.samsung.com/galaxy-spen-remote/s-pen-remote-sdk.html)
- [Android: Advanced Stylus Features](https://developer.android.com/develop/ui/views/touch-and-input/stylus-input/advanced-stylus-features)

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

## Реклама (AdMob)

Ролик за возрождение подключён, но с **тестовыми ID Google** — с ними
показывается тестовая реклама, и публиковать так нельзя. Перед выпуском:

1. Завести приложение в admob.google.com и рекламный блок «С вознаграждением».
2. Вписать свои ID в `app/src/main/res/values/ads-ids.xml`.
3. В Play Console отметить, что приложение содержит рекламу, и обновить
   раздел «Безопасность данных» — рекламный SDK собирает рекламный ID.
