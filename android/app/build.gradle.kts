plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.spenarcade"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.spenarcade"
        // S Pen Remote SDK требует Android 10+ (Note10 и новее)
        minSdk = 29
        targetSdk = 35
        versionCode = 10
        versionName = "0.9.6"
    }

    // Подпись для Play: ключ приходит из переменных окружения (секреты CI).
    // Без них release собирается с debug-ключом — годится только для своей установки.
    val keystorePath = System.getenv("KEYSTORE_FILE")
    signingConfigs {
        if (keystorePath != null) create("upload") {
            storeFile = file(keystorePath)
            storePassword = System.getenv("KEYSTORE_PASSWORD")
            keyAlias = System.getenv("KEY_ALIAS")
            keyPassword = System.getenv("KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Подписываем debug-ключом, чтобы release-APK ставился без возни
            // с keystore. Для публикации в Play ключ, разумеется, нужен свой.
            signingConfig = signingConfigs.getByName(if (keystorePath != null) "upload" else "debug")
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

    // Google Play Игры: таблицы лидеров и сохранённые игры (облачный прогресс).
    implementation("com.google.android.gms:play-services-games-v2:20.1.2")

    // AdMob: ролик за возрождение.
    implementation("com.google.android.gms:play-services-ads:23.6.0")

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
