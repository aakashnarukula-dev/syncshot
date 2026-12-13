"""Exercise the exact Room gallery query against SQLite, including pagination."""
from pathlib import Path
import re
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[1]
DAO = ROOT / 'app/src/main/java/com/app/syncshot/data/db/ScreenshotDao.kt'
DELETE_IMAGE = re.search(r'@Query\("(DELETE FROM screenshots WHERE deviceUid = :owner AND \(id = :id OR.*?)"\)', DAO.read_text()).group(1)
DELETE_MISSING = re.search(r'@Query\("(DELETE FROM screenshots WHERE deviceUid = :owner AND id = :id AND status.*?)"\)', DAO.read_text()).group(1)
RECONCILE = re.search(r'@Query\("(SELECT id FROM screenshots WHERE deviceUid = :owner AND \(:boundary.*?)"\)', DAO.read_text()).group(1)
QUERY = re.search(r'@Query\("""(.*?)"""\)', DAO.read_text(), re.S).group(1).strip()
DB = DAO.with_name('AppDb.kt').read_text()
PIN_MIGRATION = re.findall(
    r'db.execSQL\("(ALTER TABLE screenshots ADD COLUMN.*?)"\)', DB
)
INDEX_MIGRATION = re.findall(
    r'db.execSQL\("(.*?)"\)', DB.split('private val MIGRATION_4_5', 1)[1]
)


class GalleryDedupTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.db.execute('CREATE TABLE screenshots (id TEXT, sha256 TEXT, deviceUid TEXT, createdAt INTEGER, status TEXT, thumbPath TEXT, fullPath TEXT, PRIMARY KEY(deviceUid, id))')
        for statement in PIN_MIGRATION:
            self.db.execute(statement)
        for statement in INDEX_MIGRATION:
            self.db.execute(statement)

    def tearDown(self):
        self.db.close()

    def add(self, identifier, sha='same', status='local', created=100, uid='user'):
        self.db.execute('INSERT INTO screenshots (id, sha256, deviceUid, createdAt, status) VALUES (?, ?, ?, ?, ?)', (identifier, sha, uid, created, status))

    def ids(self, suffix='', owner='user'):
        return [row[0] for row in self.db.execute(QUERY + suffix, {"owner": owner})]

    def test_four_failed_attempts_render_once(self):
        for i in range(4):
            self.add(str(i))
        self.assertEqual(['3'], self.ids())
        self.assertEqual(4, self.db.execute('SELECT COUNT(*) FROM screenshots').fetchone()[0])

    def test_synced_original_wins_over_newer_orphan_preview(self):
        self.add('original', status='full', created=1)
        self.add('retry', created=999)
        self.add('thumbnail', status='thumb', created=999)
        self.assertEqual(['original'], self.ids())

    def test_distinct_images_and_unknown_hashes_stay_visible(self):
        self.add('first', sha='one')
        self.add('second', sha='two')
        self.add('unknown1', sha='')
        self.add('unknown2', sha='')
        self.assertEqual(4, len(self.ids()))

    def test_pages_have_no_duplicate_slots(self):
        for i in range(4):
            self.add('dup' + str(i), created=200)
        self.add('older', sha='different', created=100)
        self.assertEqual(['dup3'], self.ids(' LIMIT 1 OFFSET 0'))
        self.assertEqual(['older'], self.ids(' LIMIT 1 OFFSET 1'))

    def test_pins_sort_first_by_pin_time_and_unpin_returns_to_creation_order(self):
        self.add('new-shot', sha='a', status='full', created=300)
        self.add('first-pin', sha='b', status='full', created=200)
        self.add('latest-pin', sha='c', status='full', created=100)
        self.db.execute("UPDATE screenshots SET pinned = 1, pinnedAt = 400 WHERE id = 'first-pin'")
        self.db.execute("UPDATE screenshots SET pinned = 1, pinnedAt = 500 WHERE id = 'latest-pin'")
        self.assertEqual(['latest-pin', 'first-pin', 'new-shot'], self.ids())
        self.db.execute("UPDATE screenshots SET pinned = 0, pinnedAt = NULL WHERE id = 'latest-pin'")
        self.assertEqual(['first-pin', 'new-shot', 'latest-pin'], self.ids())

    def test_gallery_indexes_cover_owner_scoped_ordering_and_deduplication(self):
        paging = self.db.execute('PRAGMA index_info(index_screenshots_deviceUid_pinned_pinnedAt_createdAt_id)').fetchall()
        dedup = self.db.execute('PRAGMA index_info(index_screenshots_deviceUid_sha256)').fetchall()
        self.assertEqual(['deviceUid', 'pinned', 'pinnedAt', 'createdAt', 'id'], [row[2] for row in paging])
        self.assertEqual(['deviceUid', 'sha256'], [row[2] for row in dedup])

    def test_migration_normalizes_legacy_pin_timestamps(self):
        self.add('pinned', created=123)
        self.add('ordinary', created=456)
        self.db.execute("UPDATE screenshots SET pinned = 1 WHERE id = 'pinned'")
        self.db.execute("UPDATE screenshots SET pinnedAt = 999 WHERE id = 'ordinary'")
        for statement in INDEX_MIGRATION[:2]:
            self.db.execute(statement)
        self.assertEqual([('ordinary', None), ('pinned', 123)],
                         self.db.execute('SELECT id, pinnedAt FROM screenshots ORDER BY id').fetchall())

    def test_capped_reconciliation_preserves_ties_and_older_pins(self):
        self.add('deleted-newer', sha='a', status='full', created=300)
        self.add('page-edge', sha='b', status='full', created=200)
        self.add('same-time-on-next-page', sha='c', status='full', created=200)
        self.add('older-pin', sha='d', status='full', created=100)
        self.add('pending-upload', sha='e', status='local', created=400)
        self.add('other-account', sha='f', status='full', created=400, uid='other')
        self.db.execute("UPDATE screenshots SET pinned = 1 WHERE id = 'older-pin'")
        capped = {row[0] for row in self.db.execute(RECONCILE, {'owner': 'user', 'boundary': 200})}
        complete = {row[0] for row in self.db.execute(RECONCILE, {'owner': 'user', 'boundary': None})}
        self.assertEqual({'deleted-newer'}, capped)
        self.assertEqual({'deleted-newer', 'page-edge', 'same-time-on-next-page', 'older-pin'}, complete)

    def test_deleting_image_removes_every_retry_row(self):
        for i in range(4):
            self.add(str(i))
        self.add('keep', sha='different')
        self.db.execute(DELETE_IMAGE, {'owner': 'user', 'id': '3', 'sha': 'same'})
        self.assertEqual(['keep'], self.ids())

    def test_deleting_unknown_hash_does_not_delete_other_images(self):
        self.add('a', sha='')
        self.add('b', sha='')
        self.db.execute(DELETE_IMAGE, {'owner': 'user', 'id': 'a', 'sha': ''})
        self.assertEqual(['b'], self.ids())

    def test_gray_local_placeholder_is_removed(self):
        self.add('empty')
        self.add('empty', uid='other')
        self.db.execute(DELETE_MISSING, {'owner': 'user', 'id': 'empty'})
        self.assertEqual([], self.ids())
        self.assertEqual(['empty'], self.ids(owner='other'))

    def test_repair_cannot_delete_row_that_finished_syncing(self):
        self.add('finished', status='full')
        self.add('remote', sha='remote')
        self.db.execute("UPDATE screenshots SET fullPath = 'cloud/image.png' WHERE id = 'remote'")
        for identifier in ('finished', 'remote'):
            self.db.execute(DELETE_MISSING, {'owner': 'user', 'id': identifier})
        self.assertEqual({'finished', 'remote'}, set(self.ids()))

    def test_accounts_are_not_coalesced(self):
        self.add('a', uid='alice')
        self.add('a', uid='bob')
        self.assertEqual(['a'], self.ids(owner='alice'))
        self.db.execute(DELETE_IMAGE, {'owner': 'alice', 'id': 'a', 'sha': 'same'})
        self.assertEqual(['a'], self.ids(owner='bob'))

    def test_upgrade_preserves_v2_rows_and_accepts_identical_ids_for_two_accounts(self):
        migration = DB.split('private val MIGRATION_2_3', 1)[1].split('@Volatile', 1)[0]
        schema = re.search(r'db.execSQL\("""(.*?)"""', migration, re.S).group(1)
        columns = re.search(r'val columns = "(.*?)"', migration).group(1)
        with sqlite3.connect(':memory:') as existing:
            existing.execute(schema.replace('screenshots_by_owner', 'screenshots').replace(
                'PRIMARY KEY(deviceUid, id)', 'PRIMARY KEY(id)'))
            row = ('same-id', 'same-hash', 100, 'alice', 'Android', 'android', 320, 200, 9,
                   'image/png', None, None, 'local')
            existing.execute(f'INSERT INTO screenshots ({columns}) VALUES ({",".join("?" for _ in row)})', row)
            existing.execute(schema)
            for statement in re.findall(r'db.execSQL\("(.*?)"\)', migration):
                existing.execute(statement.replace('$columns', columns))
            self.assertEqual(row, existing.execute(f'SELECT {columns} FROM screenshots').fetchone())
            existing.execute("INSERT INTO screenshots SELECT id, sha256, createdAt, 'bob', deviceName, platform, width, height, bytes, mime, thumbPath, fullPath, status FROM screenshots")
            self.assertEqual(2, existing.execute('SELECT COUNT(*) FROM screenshots').fetchone()[0])
            for statement in PIN_MIGRATION:
                existing.execute(statement)
            self.assertEqual([(0, None), (0, None)], existing.execute('SELECT pinned, pinnedAt FROM screenshots').fetchall())


if __name__ == '__main__':
    unittest.main()
