# Сборка Android-версии

## Вариант 1 — GitHub Actions (ничего ставить не нужно)

1. Запушить репозиторий на GitHub.
2. Actions → **S Pen Arcade APK** → **Run workflow**.
3. Откройте раздел **Releases** → **CI latest build** (`ci-latest`) и скачайте `spen-arcade-rustore.apk` (APK для RuStore), `spen-arcade-play.apk` (APK Play-флейвора для проверки на устройстве) или `spen-arcade-play.aab` (AAB для Google Play). В шагах запуска этих файлов нет: у бесплатного аккаунта исчерпана квота хранилища артефактов Actions, поэтому workflow публикует сборки в релиз. Ссылки на файлы и SHA-256 видны в итогах (Summary) каждого запуска.
4. Перенесите `.apk` на устройство с Android 10 или новее и установите его (может потребоваться разрешить установку из неизвестных источников).

Без секретов подписи workflow остановится. Для личной установки без ключа используйте локальную сборку.

## Вариант 2 — локально

Нужны Node.js с npm (в CI используется Node.js 20), JDK 17 и Android SDK Platform 36. Android SDK можно установить через Android Studio.

```bash
cd web
npm ci && npm run build

cd ../android
```

Из `android/` запустите задачу нужного магазина:

| Магазин | `applicationId` | Команда Gradle | Файл |
|---|---|---|---|
| Google Play | `com.spen.arcade` | `./gradlew :app:bundlePlayRelease` | `app/build/outputs/bundle/playRelease/app-play-release.aab` |
| RuStore | `com.spenarcade` | `./gradlew :app:assembleRustoreRelease` | `app/build/outputs/apk/rustore/release/app-rustore-release.apk` |

Пространство имён Kotlin остаётся `com.spen.arcade` у обеих сборок. Без настроенного ключа локальная release-сборка использует debug-подпись. Такой APK подходит для личной установки, но не для публикации.

В PowerShell используйте `.\gradlew.bat` вместо `./gradlew`. Gradle копирует `web/dist/` в `app/src/main/assets/game/`, включая папку с музыкой; если `dist/index.html` отсутствует, сборка остановится с подсказкой.

## Про Samsung S Pen SDK

**Скачивать отдельно не нужно** — Samsung S Pen Remote SDK лежит в [`app/libs/`](app/libs/README.md). Samsung не публикует его в Maven, поэтому JAR-файлы входят в репозиторий.

Три режима ввода в играх устроены по-разному:

| Режим | Источник на Android | Нужен ли BLE / SDK |
|---|---|---|
| **В воздухе** (`air`) | `AirMotionEvent` (нормированные дельты, не градусы) и `ButtonEvent` | Для управления в воздухе нужны Air Actions и BLE |
| **Над экраном** (`hover`) | `MotionEvent` дигитайзера (`TOOL_TYPE_STYLUS`, `hover`/`contact`, `AXIS_DISTANCE`) | **Не нужен** |
| **На стекле** (`ink`) | WebView DOM `PointerEvent` (нативные слушатели не перехватывают поток) | **Не нужен** |

Поддержка Air Actions проверяется в рантайме через `SpenRemote.isFeatureEnabled(SpenRemote.FEATURE_TYPE_AIR_MOTION)` и результат `connect()`. У экрана мост читает абсолютный наклон (`MotionEvent.AXIS_TILT` и `orientation`) для коррекции виртуального наклона. Без Air Actions остаются события от дигитайзера, в том числе боковая кнопка, если устройство передаёт её через `MotionEvent`. Дельт от движения в воздухе при этом нет.

Для `hover` нужно поднести перо к экрану, не касаясь стекла. Для `ink` нужно коснуться стекла и вести штрих. Граница между наведением и касанием определяется событиями контакта, а не порогом давления, высоты или нажатием боковой кнопки.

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

В debug-сборке WebView доступен через `chrome://inspect` на компьютере при подключении телефона по USB. В консоли можно посмотреть `SPenNative.debugState()`: `airEvents` показывает число событий Air Motion, `hoverSeen` — приходили ли данные о наклоне у экрана. Подпись release-сборки debug-ключом не включает эту отладку.

## Локальная игра вдвоём

Для нативного режима нужны **два Android-устройства рядом**, оба с APK игры и сервисами Google Play для Nearby Connections. Включите Bluetooth и Wi-Fi. На обоих устройствах в меню игр откройте кнопку с двумя силуэтами и выдайте запрошенные разрешения на устройства поблизости и геолокацию. Один игрок выбирает второго из списка, второй нажимает «Принять». После соединения выберите игру в меню — раунд откроется у обоих.

Это локальное соединение через `NearbyBridge`, а не игра через интернет; в браузере нативного режима нет. На общем поле можно как соперничать, так и действовать сообща: например, в PAPER REGATTA каждая лодка борется за следующий буй, а в KINTSUGI оба могут вести разные швы одной чаши. Остальные правила и жесты — в [описании мини-игр](../README.md#мини-игры).

## Подготовка к публикации в Google Play и RuStore

Для Google Play используйте AAB варианта `playRelease`. В RuStore загружайте APK варианта `rustoreRelease` как обновление существующей карточки `com.spenarcade`.

1. **Ключ подписи.** Для Google Play используйте ключ загрузки, для обновления в RuStore — ключ подписи предыдущей версии. Если для новой карточки ещё нет ключа, создайте keystore:
   ```bash
   keytool -genkeypair -v -keystore upload.jks -keyalg RSA -keysize 2048 \
     -validity 10000 -alias upload
   base64 -w0 upload.jks   # эту строку — в секрет KEYSTORE_BASE64
   ```
   Для GitHub Actions настройте секреты `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD` (Settings → Secrets and variables → Actions). Один запуск workflow подписывает обе сборки одним ключом.

   Для подписанной локальной сборки задайте `storeFile`, `storePassword`, `keyAlias`, `keyPassword` в `android/keystore.properties`. Если магазинам нужны разные ключи, собирайте варианты по отдельности с ключом нужного магазина.
2. **Карточка приложения.** Иконка 512×512 — `store/icon-512.png`
   (исходник `store/icon.svg`). Нужны ещё скриншоты, описание и ссылка
   на политику конфиденциальности.
3. **Версия.** Перед загрузкой обновления убедитесь, что `versionCode` в `app/build.gradle.kts` выше кода предыдущей версии в этом магазине.

## Google Play Игры: Saved Games и достижения

Android-версия использует Google Play Games Services v2 для Saved Games и достижений. См. [официальное руководство по настройке](https://developer.android.com/games/pgs/console/setup).

1. В Play Console откройте проект **Play Games Services** → **Configuration** и включите **Saved Games**. Используйте стандартные области OAuth `https://www.googleapis.com/auth/games` и `https://www.googleapis.com/auth/games_lite`.
2. Привяжите к проекту Android OAuth-клиент. Пара «пакет `com.spen.arcade` + SHA-1 сертификата подписи приложения (Play App Signing, не ключ загрузки)» идентифицирует приложение, а не игрока. Если Google Play распространяет сборки с разными сертификатами, привяжите отдельный Android OAuth-клиент для каждого из них. При обычном обновлении с теми же пакетом и сертификатом пересоздавать клиент не нужно.
   Эта привязка не распространяется на пакет RuStore `com.spenarcade`.
3. В [`app/src/main/res/values/games-ids.xml`](app/src/main/res/values/games-ids.xml) ресурс `game_services_project_id` — непереводимая строка с числовым ID проекта Play Games Services из **Configuration**. Для текущего проекта уже указан `44899638692`; это не заменяет привязку OAuth-клиента.
4. Достижения необязательны. Чтобы включить нужные достижения, создайте их в Play Console и добавьте в `games-ids.xml` непереводимые строки (`translatable="false"`) только с реальными ID этих достижений:
   - `achievement_first_score`
   - `achievement_three_modes`
   - `achievement_arcade_tour`
   - `achievement_first_delivery`
   - `achievement_first_buoy`
   - `achievement_nursery_keeper`
   - `achievement_quiet_current` — личный рекорд не ниже 500 очков в каждой из игр LUMINOUS SHOAL и ECHO SONAR.
   - `achievement_ink_and_wind` — личный рекорд не ниже 1000 очков в каждой из игр KINTSUGI и PAPER REGATTA.
   - `achievement_workshop_passport` — хотя бы по одному постоянному улучшению в трёх разных игровых магазинах; косметика не учитывается.

Локальные рекорды в обеих сборках доступны офлайн и без входа. В этом выпуске сборка для RuStore (`rustoreRelease`) не использует авторизацию Google Play Игр: в ней нет облачных сохранений и кнопки «ДОСТИЖЕНИЯ». В сборке Google Play (`playRelease`) Saved Games и достижения по-прежнему доступны при настроенном сервисе. Одного ID проекта недостаточно для достижений: `PlayGamesNative.hasAchievements()` возвращает `true`, только если настроен также хотя бы один непустой ID достижения. Тогда в панели рекордов сборки Google Play появляется кнопка «ДОСТИЖЕНИЯ»; она открывает экран достижений и при необходимости предлагает войти. В браузере этой кнопки нет.

Облачное сохранение Saved Games относится к аккаунту Google Play Игр, под которым выполнен вход. Оно содержит рекорды, монеты, покупки, экипировку и разблокированные игры. Настройки игры не передаются в облако.

Перед публикацией добавьте тестовый аккаунт в список тестировщиков Play Games Services и установите подписанную Google Play сборку из тестового трека. Проверьте вход под этим аккаунтом, запись прогресса и его восстановление под тем же аккаунтом на другом устройстве или в чистой установке. Если достижения настроены, проверьте открытие их экрана из панели рекордов и получение настроенного достижения.

## Реклама за возрождение

Конфигурация хранится в [`app/src/main/res/values/ads-ids.xml`](app/src/main/res/values/ads-ids.xml):

| Провайдер | Ресурсы в репозитории | Для выпуска |
|---|---|---|
| **Яндекс Реклама** | `yandex_rewarded_ad_unit = R-M-20724311-1` — блок с вознаграждением приложения «S Pen Arcade» (appId 20724311) из кабинета РСЯ | Укажите ID своего блока с вознаграждением из кабинета партнёрской сети Яндекса. Пустое значение отключает запросы к Яндексу. Сеть используется в РФ (`ads_region = auto` для сборки RuStore и для play-сборки с российской SIM/локалью; `rf` — принудительно). |
| **AdMob** | `admob_app_id` и `admob_rewarded_unit` — официальные тестовые ID Google | Замените оба на ID своего приложения и блока с вознаграждением. Пока в `admob_rewarded_unit` остаётся тестовый ID Google, `AdsBridge` не запрашивает AdMob, чтобы тестовые ролики не перехватывали показы Яндекс Рекламы. AdMob используется для non-RF (`ads_region = global` — принудительно). |

`AdsBridge` заранее загружает рекламу (`com.yandex.android:mobileads` 8.6.0 для Яндекс Рекламы и AdMob при наличии рабочего ID блока). При нажатии «Возродиться» приоритет у **Яндекс Рекламы**; если она не готова, при настроенном рабочем AdMob выбирается **AdMob**. При ошибке показа мост может один раз переключиться на другой готовый провайдер. Наличие ID не гарантирует, что сеть вернёт ролик.

- **Ролик показан:** для возрождения нужен сигнал о награде от SDK. Закрытие ролика до этого сигнала оставляет игрока на экране итога без возрождения.
- **Ролик недоступен:** если устройство офлайн, загрузка не успела или ошибка показа оставила игру без рабочего провайдера, по политике проекта возрождение выдаётся без ролика. В браузере рекламного моста нет и продолжение тоже без ролика.
- **Ограничение:** продолжение с тем же счётом доступно не более одного раза за одиночный раунд. При активном соединении игры вдвоём кнопка скрыта.

Перед выпуском отметьте наличие рекламы в Play Console и заполните раздел «Безопасность данных» с учётом используемых SDK и рекламного идентификатора.
