import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.spen.arcade"
    compileSdk = 36

    defaultConfig {
        // S Pen Remote SDK требует Android 10+ (Note10 и новее)
        minSdk = 29
        targetSdk = 36
        versionCode = 15
        versionName = "0.12.0"
    }

    flavorDimensions += "store"
    productFlavors {
        create("play") {
            dimension = "store"
            applicationId = "com.spen.arcade"
        }
        create("rustore") {
            dimension = "store"
            applicationId = "com.spenarcade"
        }
    }

    // Подпись для RuStore и Google Play:
    // 1. Из переменных окружения CI (секреты GitHub Actions).
    // 2. Или из локального файла keystore.properties в папке android/ (для локальной сборки).
    // Без ключа debug-подпись release допустима только для локальной smoke-проверки.
    val keystorePropsFile = rootProject.file("keystore.properties")
    val keystoreProps = Properties()
    if (keystorePropsFile.exists()) {
        keystorePropsFile.inputStream().use { keystoreProps.load(it) }
    }

    val keystorePath = System.getenv("KEYSTORE_FILE") ?: keystoreProps.getProperty("storeFile")
    signingConfigs {
        if (keystorePath != null) create("upload") {
            storeFile = file(keystorePath)
            storePassword = System.getenv("KEYSTORE_PASSWORD") ?: keystoreProps.getProperty("storePassword")
            keyAlias = System.getenv("KEY_ALIAS") ?: keystoreProps.getProperty("keyAlias")
            keyPassword = System.getenv("KEY_PASSWORD") ?: keystoreProps.getProperty("keyPassword")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = when {
                keystorePath != null -> signingConfigs.getByName("upload")
                System.getenv("CI") != "true" -> signingConfigs.getByName("debug")
                else -> throw GradleException("В CI для release-сборки требуется ключ подписи (KEYSTORE_FILE).")
            }
        }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.activity:activity:1.9.2")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")

    // Google Play Игры: достижения и облачные сохранения.
    implementation("com.google.android.gms:play-services-games-v2:20.1.2")

    // RuStore SDK: обновления приложений и внутриигровые отзывы.
    implementation("ru.rustore.sdk:appupdate:10.5.2")
    implementation("ru.rustore.sdk:review:10.5.2")

    // Реклама за возрождение: VK Реклама (myTarget, RuStore / РФ) + AdMob (Google Play).
    implementation("com.google.android.gms:play-services-ads:23.6.0")
    // UMP (consent-форма Google) для AdMob в non-RF регионах.
    implementation("com.google.android.ump:user-messaging-platform:3.1.0")
    implementation("com.google.android.gms:play-services-ads-identifier:18.1.0")
    implementation("com.my.target:mytarget-sdk:5.51.2")

    // Nearby Connections: игра вдвоём на телефонах рядом.
    implementation("com.google.android.gms:play-services-nearby:19.3.0")

    // Samsung Pen Remote SDK v1.0.1 — лежит в app/libs/ и коммитится вместе
    // с проектом: Samsung не публикует его в Maven, только ZIP-архивом с сайта.
    // Импортируется напрямую, чтобы компилятор ловил расхождения в сигнатурах.
    implementation(fileTree("libs") { include("*.jar", "*.aar") })
}

// Веб-часть живёт отдельным npm-проектом. Копируем её сборку в assets перед
// каждым билдом и падаем с понятным сообщением, если её забыли собрать —
// иначе приложение просто запустится с чёрным экраном, и причина неочевидна.
val webDist = rootProject.file("../web/dist/index.html")

val copyWebBuild by tasks.registering(Copy::class) {
    doFirst {
        if (!webDist.exists()) {
            throw GradleException(
                "Не найдена сборка игры: ${webDist.path}\n" +
                "Сначала выполни:  cd web && npm ci && npm run build"
            )
        }
    }
    // Вся сборка целиком: index.html и папка music/ рядом с ним.
    from(webDist.parentFile)
    into(layout.projectDirectory.dir("src/main/assets/game"))
}

tasks.named("preBuild") { dependsOn(copyWebBuild) }
