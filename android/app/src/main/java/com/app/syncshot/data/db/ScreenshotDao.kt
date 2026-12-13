package com.app.syncshot.data.db

import androidx.paging.PagingSource
import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Upsert

@Dao
interface ScreenshotDao {
    /** Older builds could leave several optimistic IDs for the same bytes.
     * Prefer a complete synced row, then a stable newest row. Keep originals;
     * deduplicate before Paging applies LIMIT/OFFSET, not inside the UI. */
    @Query("""
        SELECT s.* FROM screenshots AS s
        WHERE s.deviceUid = :owner AND (s.sha256 = '' OR s.id = (
            SELECT candidate.id FROM screenshots AS candidate
            WHERE candidate.sha256 = s.sha256 AND candidate.deviceUid = s.deviceUid
            ORDER BY candidate.pinned DESC, CASE candidate.status WHEN 'full' THEN 2 WHEN 'thumb' THEN 1 ELSE 0 END DESC,
                candidate.createdAt DESC, candidate.id DESC
            LIMIT 1
        ))
        ORDER BY s.pinned DESC, s.pinnedAt DESC, s.createdAt DESC, s.id DESC
    """)
    fun pagingSource(owner: String): PagingSource<Int, ScreenshotEntity>

    @Upsert
    suspend fun upsertAll(items: List<ScreenshotEntity>)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertLocalPreview(item: ScreenshotEntity)

    @Query("DELETE FROM screenshots WHERE deviceUid = :owner AND sha256 = :sha AND id != :canonicalId AND status = 'local'")
    suspend fun removeLocalDuplicates(owner: String, sha: String, canonicalId: String)

    @Query("SELECT * FROM screenshots WHERE status = 'local'")
    suspend fun localPreviews(): List<ScreenshotEntity>

    @Query("DELETE FROM screenshots WHERE deviceUid = :owner AND (id = :id OR (:sha != '' AND sha256 = :sha))")
    suspend fun deleteImage(owner: String, sha: String, id: String)

    @Query("SELECT * FROM screenshots WHERE deviceUid = :owner AND id = :id")
    suspend fun byId(owner: String, id: String): ScreenshotEntity?

    @Query("SELECT id FROM screenshots WHERE deviceUid = :owner AND pinned = 1")
    suspend fun pinnedIds(owner: String): List<String>

    @Query("DELETE FROM screenshots WHERE deviceUid = :owner AND id = :id AND pinned = 1")
    suspend fun deleteMissingPin(owner: String, id: String)

    @Query("DELETE FROM screenshots WHERE deviceUid = :owner AND id = :id AND status = 'local' AND (thumbPath IS NULL OR thumbPath = '') AND (fullPath IS NULL OR fullPath = '')")
    suspend fun deleteMissingLocal(owner: String, id: String)

    /** Reconcile a fresh Firestore snapshot into Room: drop any local row that
     *  falls within the snapshot's time window (createdAt >= the oldest doc it
     *  carries) but is absent from it — i.e. deleted on another device. Bounded
     *  to the window so it never wipes paged history beyond the 100-doc listener.
     *  Caller must pass a non-empty `ids`. */
    // Reconcile queries never touch status="local" rows — those are optimistic,
    // just-captured shots that haven't synced to Firestore yet, so they're absent
    // from any server snapshot by definition and must not be pruned.

    @Query("SELECT id FROM screenshots WHERE deviceUid = :owner AND createdAt >= :minCreated AND status != 'local'")
    suspend fun syncedIds(owner: String, minCreated: Long): List<String>

    @Query("DELETE FROM screenshots WHERE deviceUid = :owner AND id IN (:ids) AND status != 'local'")
    suspend fun removeSynced(owner: String, ids: List<String>)

    /** Drop all synced rows (empty server set) while keeping un-synced local ones. */
    @Query("DELETE FROM screenshots WHERE deviceUid = :owner AND status != 'local'")
    suspend fun clearSynced(owner: String)

    @Query("DELETE FROM screenshots")
    suspend fun clear()
}
