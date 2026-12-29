package com.app.syncshot.data.db

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import com.app.syncshot.data.ScreenshotDoc

/** Local mirror of a screenshot doc so the grid renders instantly on cold start,
 *  before any Firestore listener has fired. */
@Entity(
    tableName = "screenshots",
    primaryKeys = ["deviceUid", "id"],
    indices = [
        Index(value = ["deviceUid", "sha256"]),
        Index(value = ["deviceUid", "pinned", "pinnedAt", "createdAt", "id"]),
    ],
)
data class ScreenshotEntity(
    val id: String,
    val sha256: String,
    val createdAt: Long,
    val deviceUid: String,
    val deviceName: String,
    val platform: String,
    val width: Int,
    val height: Int,
    val bytes: Long,
    val mime: String,
    val thumbPath: String?,
    val fullPath: String?,
    val status: String,
    @ColumnInfo(defaultValue = "0") val pinned: Boolean = false,
    val pinnedAt: Long? = null,
    val preview: String? = null,
) {
    companion object {
        fun of(d: ScreenshotDoc) = ScreenshotEntity(
            id = d.id,
            sha256 = d.sha256,
            createdAt = d.createdAt,
            deviceUid = d.deviceUid,
            deviceName = d.deviceName,
            platform = d.platform,
            width = d.width,
            height = d.height,
            bytes = d.bytes,
            mime = d.mime,
            thumbPath = d.thumbPath,
            preview = d.preview,
            fullPath = d.fullPath,
            status = d.status,
            pinned = d.pinned,
            pinnedAt = if (d.pinned) d.pinnedAt ?: d.createdAt else null,
        )
    }
}
