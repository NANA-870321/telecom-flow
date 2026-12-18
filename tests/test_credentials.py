"""Credential vault storage tests. Run with unittest discover from repo root."""
import base64
import sys
import tempfile
import unittest
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
TEST_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(APP_DIR))
from storage import ConflictError, Store, ValidationError


def b64(raw):
    return base64.b64encode(raw).decode("ascii")


class CredentialVaultTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="credential-test-", dir=TEST_DIR)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.salt = b64(bytes(range(16)))
        self.iv = b64(bytes(range(12)))
        self.cipher = b64(b"x" * 32)

    def tearDown(self):
        self.temp.cleanup()

    def setup_vault(self):
        return self.store.setup_credential_vault({
            "salt": self.salt, "iterations": 250000,
            "key_iv": self.iv, "key_cipher": self.cipher,
            "check_iv": self.iv, "check_cipher": self.cipher,
            "recovery_salt": b64(bytes(range(16,32))),
            "recovery_iv": self.iv, "recovery_cipher": self.cipher,
        })

    def create_entry(self, **overrides):
        payload = {
            "title": "移动工程平台", "url": "https://example.test/login",
            "person": "张工", "account": "zhang.gong",
            "password_iv": self.iv, "password_cipher": self.cipher,
            "notes_iv": "", "notes_cipher": "",
        }
        payload.update(overrides)
        return self.store.create_credential(payload)

    def test_vault_setup_is_single_and_persists(self):
        self.assertFalse(self.store.credential_vault_status()["configured"])
        with self.assertRaises(ValidationError):
            self.store.create_credential({
                "title": "x", "account": "a", "password_iv": self.iv,
                "password_cipher": self.cipher,
            })
        vault = self.setup_vault()
        self.assertTrue(vault["configured"])
        reopened = Store(self.store.data_dir)
        status = reopened.credential_vault_status()
        self.assertTrue(status["configured"])
        self.assertEqual(status["salt"], self.salt)
        self.assertEqual(status["iterations"], 250000)
        self.assertTrue(status["recovery_configured"])
        with self.assertRaises(ValidationError):
            self.setup_vault()

    def test_create_update_delete_never_store_plaintext_password(self):
        self.setup_vault()
        entry = self.create_entry()
        self.assertEqual(entry["title"], "移动工程平台")
        self.assertEqual(entry["account"], "zhang.gong")
        self.assertEqual(entry["password_cipher"], self.cipher)
        self.assertEqual(self.store.list_credentials()[0]["id"], entry["id"])
        with self.assertRaises(ValidationError):
            self.store.create_credential({
                "title": "缺密码", "account": "a", "password_iv": "bad",
                "password_cipher": self.cipher,
            })
        updated = self.store.update_credential(entry["id"], {"account": "new.account"})
        self.assertEqual(updated["account"], "new.account")
        deleted = self.store.delete_credential(entry["id"])
        self.assertEqual(deleted["deleted"], entry["id"])
        self.assertEqual(self.store.list_credentials(), [])

    def test_rekey_and_recovery_metadata_preserve_entries(self):
        self.setup_vault()
        entry = self.create_entry()
        new_salt = b64(bytes(range(32, 48)))
        self.store.rekey_credential_vault({
            "salt": new_salt, "iterations": 250000,
            "key_iv": self.iv, "key_cipher": self.cipher,
            "check_iv": self.iv, "check_cipher": self.cipher,
            "recovery_salt": b64(bytes(range(48, 64))),
            "recovery_iv": self.iv, "recovery_cipher": self.cipher,
        })
        status = self.store.credential_vault_status()
        self.assertEqual(status["salt"], new_salt)
        self.assertTrue(status["recovery_configured"])
        self.assertEqual(self.store.list_credentials()[0]["id"], entry["id"])
        rotated = self.store.set_credential_recovery({
            "recovery_salt": b64(bytes(range(64, 80))),
            "recovery_iv": self.iv, "recovery_cipher": self.cipher,
        })
        self.assertTrue(rotated["recovery_configured"])
        self.assertEqual(len(self.store.list_credentials()), 1)

    def test_manual_categories_create_assign_rename_and_delete(self):
        self.setup_vault()
        first = self.create_entry(title="PMS · 润建", account="runjian")
        second = self.create_entry(title="数字监理 · 张工", account="zhang")
        self.assertEqual(first["category"], "PMS")
        self.assertEqual(second["category"], "数字监理")
        names = {row["name"] for row in self.store.list_credential_categories()}
        self.assertTrue({"其他", "PMS", "数字监理"} <= names)
        self.store.create_credential_category({"name": "重点项目"})
        assigned = self.store.assign_credentials_category({
            "ids": [first["id"], second["id"]], "category": "重点项目",
        })
        self.assertEqual(assigned["updated"], 2)
        self.assertEqual({row["category"] for row in self.store.list_credentials()}, {"重点项目"})
        with self.assertRaises(ValidationError):
            self.store.delete_credential_category("其他")
        with self.assertRaises(Exception):
            self.store.delete_credential_category("重点项目")
        renamed = self.store.rename_credential_category("重点项目", {"name": "专项账号"})
        self.assertEqual(renamed["renamed"], 2)
        self.assertEqual({row["category"] for row in self.store.list_credentials()}, {"专项账号"})
        with self.assertRaises(Exception):
            self.store.rename_credential_category("专项账号", {"name": "PMS"})
        self.assertEqual(self.store.update_credential(first["id"], {"category": "其他"})["category"], "其他")

    def test_reset_removes_vault_and_entries(self):
        self.setup_vault()
        self.create_entry()
        result = self.store.reset_credential_vault()
        self.assertFalse(result["configured"])
        self.assertEqual(self.store.list_credentials(), [])
        self.assertFalse(self.store.credential_vault_status()["configured"])


if __name__ == "__main__":
    unittest.main()
