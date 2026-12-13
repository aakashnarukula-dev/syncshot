package com.app.syncshot.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(entities = [ScreenshotEntity::class], version = 4, exportSchema = false)
abstract class AppDb : RoomDatabase() {
    abstract fun screenshots(): ScreenshotDao

    companion object {
        private val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("CREATE INDEX IF NOT EXISTS index_screenshots_sha256 ON screenshots (sha256)")
            }
        }
        private val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("""
                    CREATE TABLE screenshots_by_owner (
                        id TEXT NOT NULL, sha256 TEXT NOT NULL, createdAt INTEGER NOT NULL,
                        deviceUid TEXT NOT NULL, deviceName TEXT NOT NULL, platform TEXT NOT NULL,
                        width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL,
                        mime TEXT NOT NULL, thumbPath TEXT, fullPath TEXT, status TEXT NOT NULL,
                        PRIMARY KEY(deviceUid, id)
                    )
                """.trimIndent())
                val columns = "id, sha256, createdAt, deviceUid, deviceName, platform, width, height, bytes, mime, thumbPath, fullPath, status"
                db.execSQL("INSERT INTO screenshots_by_owner ($columns) SELECT $columns FROM screenshots")
                db.execSQL("DROP TABLE screenshots")
                db.execSQL("ALTER TABLE screenshots_by_owner RENAME TO screenshots")
                db.execSQL("CREATE INDEX index_screenshots_sha256 ON screenshots (sha256)")
            }
        }

        @Volatile private var instance: AppDb? = null

        internal val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE screenshots ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
                db.execSQL("ALTER TABLE screenshots ADD COLUMN pinnedAt INTEGER")
            }
        }

        fun get(context: Context): AppDb = instance ?: synchronized(this) {
            instance ?: Room.databaseBuilder(
                context.applicationContext, AppDb::class.java, "ssx.db"
            ).addMigrations(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4).build().also { instance = it }
        }
    }
}
