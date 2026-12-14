// Offline viewer. Only a deliberate click can copy one initial password.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

namespace ClassroomBeta;

// Publish the Windows privacy formats and the text under one clipboard lock.
// Never read clipboard contents or clear a subsequent copy, even of identical text.
internal sealed class PasswordClipboard : IDisposable
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint RegisterClipboardFormatW(string name);
    [DllImport("user32.dll")]
    static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool CloseClipboard();
    [DllImport("user32.dll")]
    static extern bool EmptyClipboard();
    [DllImport("user32.dll")]
    static extern IntPtr SetClipboardData(uint format, IntPtr data);
    [DllImport("user32.dll")]
    static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")]
    static extern uint GetClipboardSequenceNumber();
    [DllImport("kernel32.dll")]
    static extern IntPtr GlobalAlloc(uint flags, nuint size);
    [DllImport("kernel32.dll")]
    static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")]
    static extern bool GlobalUnlock(IntPtr memory);
    [DllImport("kernel32.dll")]
    static extern IntPtr GlobalFree(IntPtr memory);

    readonly Form owner;
    readonly System.Windows.Forms.Timer timer = new();
    readonly uint exclude = RegisterClipboardFormatW("ExcludeClipboardContentFromMonitorProcessing");
    readonly uint history = RegisterClipboardFormatW("CanIncludeInClipboardHistory");
    readonly uint cloud = RegisterClipboardFormatW("CanUploadToCloudClipboard");
    uint? sequence;
    IntPtr window;
    internal event Action<bool> Expired;

    internal PasswordClipboard(Form owner)
    {
        this.owner = owner;
        timer.Tick += (_, _) => {
            bool done = ClearIfOwned();
            Expired?.Invoke(done);
        };
    }

    static bool Publish(uint format, byte[] data)
    {
        const uint movableZeroed = 0x0042; // GMEM_MOVEABLE | GMEM_ZEROINIT
        IntPtr block = GlobalAlloc(movableZeroed, (nuint)data.Length);
        if (block == IntPtr.Zero) return false;
        try {
            IntPtr bytes = GlobalLock(block);
            if (bytes == IntPtr.Zero) return false;
            try { Marshal.Copy(data, 0, bytes, data.Length); }
            finally { GlobalUnlock(block); }
            if (SetClipboardData(format, block) == IntPtr.Zero) return false;
            block = IntPtr.Zero; // Ownership passed to Windows.
            return true;
        } finally {
            if (block != IntPtr.Zero) {
                var bytes = GlobalLock(block);
                if (bytes != IntPtr.Zero) {
                    Marshal.Copy(new byte[data.Length], 0, bytes, data.Length);
                    GlobalUnlock(block);
                }
                GlobalFree(block);
            }
        }
    }

    internal bool Copy(string value)
    {
        const uint unicodeText = 13;
        if (exclude == 0 || history == 0 || cloud == 0 || owner.IsDisposed
            || !Regex.IsMatch(value, @"\A[A-Za-z0-9_-]{43}\z")) return false;
        var handle = owner.Handle;
        if (!OpenClipboard(handle)) return false;
        try {
            if (!EmptyClipboard()) return false;
            timer.Stop();
            sequence = null;
            var off = new byte[4];
            if (!Publish(exclude, off) || !Publish(history, off) || !Publish(cloud, off)) return false;
            var text = new byte[(value.Length + 1) * 2];
            try {
                Encoding.Unicode.GetBytes(value, 0, value.Length, text, 0);
                if (!Publish(unicodeText, text)) return false;
            } finally { CryptographicOperations.ZeroMemory(text); }
        } finally { CloseClipboard(); }
        window = handle;
        sequence = GetClipboardSequenceNumber();
        timer.Interval = 30000;
        timer.Start();
        return true;
    }

    internal bool ClearIfOwned()
    {
        if (!sequence.HasValue) return true;
        timer.Stop();
        bool done = false;
        if (OpenClipboard(window)) {
            try {
                done = GetClipboardOwner() != window || GetClipboardSequenceNumber() != sequence || EmptyClipboard();
            } finally { CloseClipboard(); }
        }
        if (done) sequence = null;
        else {
            timer.Interval = 500;
            timer.Start();
        }
        return done;
    }

    public void Dispose()
    {
        ClearIfOwned();
        timer.Dispose();
    }
}

public static class Delivery
{
    const string Schema = "classroom-text-beta-v1";
    const string Site = "https://class.mumao.cc";
    const string PrivateFile = "delivery.dpapi";
    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;

    static void Require(bool value)
    {
        if (!value) throw new InvalidDataException("Invalid delivery");
    }

    static byte[] Entropy(bool synthetic) =>
        Encoding.ASCII.GetBytes(Schema + (synthetic ? "/VMware-fixture" : "/recipient"));

    static void Permissions(FileSystemSecurity acl, bool directory)
    {
        Require(!directory || acl.AreAccessRulesProtected);
        Require(User.Equals(acl.GetOwner(typeof(SecurityIdentifier))));
        bool full = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            Require(rule.IdentityReference.Equals(User) && rule.AccessControlType == AccessControlType.Allow);
            full |= rule.FileSystemRights.HasFlag(FileSystemRights.FullControl)
                && !rule.PropagationFlags.HasFlag(PropagationFlags.InheritOnly);
        }
        Require(full);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct HandleInfo
    {
        internal uint Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        internal uint Serial, High, Low, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out HandleInfo info);

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr Descriptor;
        internal int InheritHandle;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);

    // CreateDirectoryW refuses an existing directory and installs the protected
    // DACL at creation. Never acquire a pre-existing directory by changing its ACL.
    static void CreateFresh(string path)
    {
        var acl = new DirectorySecurity();
        acl.SetOwner(User);
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(User, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        var pinned = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try {
            var sa = new SecurityAttributes {
                Length = Marshal.SizeOf<SecurityAttributes>(),
                Descriptor = pinned.AddrOfPinnedObject()
            };
            Require(CreateDirectoryW(path, ref sa));
        } finally { pinned.Free(); }
    }

    static DirectoryInfo Folder(string path, bool synthetic, bool create)
    {
        Require(Regex.IsMatch(path, @"\A[A-Za-z]:\\[^:*?""<>|/]+\z"));
        Require(String.Equals(Path.GetFullPath(path), path, StringComparison.OrdinalIgnoreCase));
        var dir = new DirectoryInfo(path);
        Require(dir.Parent != null && !String.IsNullOrWhiteSpace(dir.Name));
        var volume = new DriveInfo(dir.Root.FullName);
        Require(volume.DriveType == DriveType.Fixed && volume.DriveFormat == "NTFS");
        Require(synthetic ? dir.Name == "delivery-synthetic" :
            dir.Name != "delivery-synthetic" && String.Equals(volume.Name, @"J:\", StringComparison.OrdinalIgnoreCase));
        for (var part = dir; part != null; part = part.Parent) {
            Require(!part.Name.EndsWith(' ') && !part.Name.EndsWith('.'));
            if (part != dir || !create)
                Require(part.Exists && !part.Attributes.HasFlag(FileAttributes.ReparsePoint));
        }
        if (create) CreateFresh(dir.FullName);
        dir.Refresh();
        Require(dir.Exists && !dir.Attributes.HasFlag(FileAttributes.ReparsePoint));
        Permissions(dir.GetAccessControl(), true);
        return dir;
    }

    static void Write(DirectoryInfo dir, string name, byte[] bytes)
    {
        var acl = new FileSecurity();
        acl.SetOwner(User);
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(User, FileSystemRights.FullControl, AccessControlType.Allow));
        var file = new FileInfo(Path.Combine(dir.FullName, name));
        using var stream = file.Create(FileMode.CreateNew, FileSystemRights.FullControl, FileShare.None, 4096,
            FileOptions.WriteThrough, acl);
        stream.Write(bytes);
        stream.Flush(true);
    }

    static byte[] Read(DirectoryInfo dir, string name, int limit)
    {
        var file = new FileInfo(Path.Combine(dir.FullName, name));
        Require(file.Exists && !file.Attributes.HasFlag(FileAttributes.ReparsePoint));
        using var stream = file.Open(FileMode.Open, FileAccess.Read, FileShare.Read);
        Require(GetFileInformationByHandle(stream.SafeFileHandle, out var info)
            && info.Links == 1 && stream.Length > 0 && stream.Length <= limit);
        Permissions(stream.GetAccessControl(), false);
        var bytes = new byte[(int)stream.Length];
        stream.ReadExactly(bytes);
        return bytes;
    }

    public static void Initialize(string path, bool synthetic, string scriptRoot, string runtime)
    {
        Require(Regex.IsMatch(runtime, @"\A[A-Za-z]:\\[ -~]+\z") && !runtime.Contains('%') && !runtime.Contains('"'));
        Require(File.Exists(Path.Combine(runtime, "pwsh.exe")));
        byte[] script = File.ReadAllBytes(Path.Combine(scriptRoot, "Delivery.ps1"));
        byte[] library = File.ReadAllBytes(Path.Combine(scriptRoot, "Delivery.cs"));
        string launcher = File.ReadAllText(Path.Combine(scriptRoot, "Delivery.cmd"));
        Require(launcher.Contains("__CLASSROOM_RUNTIME__"));
        launcher = launcher.Replace("__CLASSROOM_RUNTIME__", runtime).ReplaceLineEndings("\r\n");
        var dir = Folder(path, synthetic, true);
        using var rsa = RSA.Create(4096);
        byte[] secret = rsa.ExportPkcs8PrivateKey();
        try {
            Write(dir, PrivateFile, ProtectedData.Protect(secret, Entropy(synthetic), DataProtectionScope.CurrentUser));
        } finally { CryptographicOperations.ZeroMemory(secret); }
        Write(dir, "Delivery.cs", library);
        Write(dir, "Delivery.ps1", script);
        Write(dir, "Delivery.cmd", Encoding.ASCII.GetBytes(launcher));
        Write(dir, "delivery.der", rsa.ExportSubjectPublicKeyInfo());
    }

    static void Shape(JsonElement obj, params string[] fields)
    {
        var names = new HashSet<string>(fields, StringComparer.Ordinal);
        Require(obj.ValueKind == JsonValueKind.Object);
        foreach (var prop in obj.EnumerateObject()) Require(names.Remove(prop.Name));
        Require(names.Count == 0);
    }

    static byte[] Binary(JsonElement obj, string field)
    {
        var prop = obj.GetProperty(field);
        var value = prop.GetBytesFromBase64();
        Require(prop.ValueEquals(Convert.ToBase64String(value)));
        return value;
    }

    static RSA Private(DirectoryInfo dir, bool synthetic)
    {
        byte[] key = ProtectedData.Unprotect(Read(dir, PrivateFile, 8192), Entropy(synthetic), DataProtectionScope.CurrentUser);
        var rsa = RSA.Create();
        try {
            rsa.ImportPkcs8PrivateKey(key, out int used);
            Require(used == key.Length && rsa.KeySize == 4096 &&
                CryptographicOperations.FixedTimeEquals(rsa.ExportSubjectPublicKeyInfo(), Read(dir, "delivery.der", 1024)));
            return rsa;
        } catch { rsa.Dispose(); throw; }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    // No passwords or seeds are returned to PowerShell. The digest must come
    // independently from the committed authorization record on the server.
    static byte[] Open(DirectoryInfo dir, bool synthetic)
    {
        byte[] package = Read(dir, "delivery.enc", 65536);
        string hex = Encoding.ASCII.GetString(Read(dir, "package.sha256", 66));
        Require(Regex.IsMatch(hex, @"\A[0-9A-Fa-f]{64}(?:\r?\n)?\z"));
        Require(CryptographicOperations.FixedTimeEquals(SHA256.HashData(package), Convert.FromHexString(hex[..64])));
        using var envelope = JsonDocument.Parse(package);
        var root = envelope.RootElement;
        Shape(root, "schema", "key", "nonce", "data");
        Require(root.GetProperty("schema").ValueEquals(Schema));
        byte[] wrapped = Binary(root, "key"), nonce = Binary(root, "nonce"), data = Binary(root, "data");
        Require(wrapped.Length == 512 && nonce.Length == 12 && data.Length > 16);
        using var rsa = Private(dir, synthetic);
        byte[] aes = rsa.Decrypt(wrapped, RSAEncryptionPadding.OaepSHA256);
        byte[] clear = new byte[data.Length - 16];
        try {
            Require(aes.Length == 32);
            using var cipher = new AesGcm(aes, 16);
            cipher.Decrypt(nonce, data.AsSpan(0, clear.Length), data.AsSpan(clear.Length), clear, Encoding.ASCII.GetBytes(Schema));
            return clear;
        } catch { CryptographicOperations.ZeroMemory(clear); throw; }
        finally { CryptographicOperations.ZeroMemory(aes); }
    }

    static string Login(int i) => (i == 0 ? "admin" : "student" + i.ToString("D2", System.Globalization.CultureInfo.InvariantCulture))
        + "@class.mumao.cc";

    static JsonElement Accounts(JsonDocument doc)
    {
        var root = doc.RootElement;
        Shape(root, "schema", "site", "accounts");
        Require(root.GetProperty("schema").ValueEquals(Schema) && root.GetProperty("site").ValueEquals(Site));
        var rows = root.GetProperty("accounts");
        Require(rows.ValueKind == JsonValueKind.Array && rows.GetArrayLength() == 11);
        var unique = new HashSet<string>(StringComparer.Ordinal);
        for (int i = 0; i < 11; i++) {
            var row = rows[i];
            Shape(row, "role", "login", "password", "totp");
            Require(row.GetProperty("role").ValueEquals(i == 0 ? "admin" : "student"));
            Require(row.GetProperty("login").ValueEquals(Login(i)));
            var factor = row.GetProperty("totp");
            Require(i == 0 ? Regex.IsMatch(factor.GetString(), @"\A[A-Z2-7]{32}\z") : factor.ValueKind == JsonValueKind.Null);
            string password = row.GetProperty("password").GetString();
            Require(Regex.IsMatch(password, @"\A[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z") && unique.Add(password));
        }
        return rows;
    }

    public static void Verify(string path, bool synthetic)
    {
        byte[] clear = Open(Folder(path, synthetic, false), synthetic);
        try {
            using var doc = JsonDocument.Parse(clear);
            Accounts(doc);
        } finally { CryptographicOperations.ZeroMemory(clear); }
    }

    public static void View(string path)
    {
        byte[] clear = Open(Folder(path, false, false), false);
        try {
            using var doc = JsonDocument.Parse(clear);
            Show(Accounts(doc));
        } finally { CryptographicOperations.ZeroMemory(clear); }
    }

    static void Show(JsonElement accounts)
    {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        Application.EnableVisualStyles();
        using var font = new Font("Microsoft YaHei UI", 10);
        using var mono = new Font("Consolas", 12);
        using var form = new Form {
            Text = "课间 · 首次登录", StartPosition = FormStartPosition.CenterScreen,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            Font = font, AutoScaleMode = AutoScaleMode.Dpi, ClientSize = new Size(685, 448)
        };
        using var clipboard = new PasswordClipboard(form);
        Label LabelAt(string text, int y, int height = 28) {
            var label = new Label { Text = text, Location = new Point(24, y), Size = new Size(637, height), AutoSize = false };
            form.Controls.Add(label);
            return label;
        }
        LabelAt(Site + "     选择需要查看的内测账号", 22);
        var picker = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList,
            Location = new Point(24, 55), Width = 635 };
        for (int i = 0; i < 11; i++) picker.Items.Add((i == 0 ? "管理员    " : "学生    ") + Login(i));
        form.Controls.Add(picker);
        LabelAt("初始密码", 108);
        var copy = new Button { Text = "复制初始密码", Location = new Point(24, 184), Size = new Size(154, 36) };
        form.Controls.Add(copy);
        var status = new Label { Location = new Point(190, 190), Size = new Size(470, 48) };
        form.Controls.Add(status);
        var factor = LabelAt("验证器设置密钥", 246);
        var hint = LabelAt("", 340, 90);
        using var timer = new System.Windows.Forms.Timer { Interval = 20000 };
        var reveal = new List<Action>();
        (TextBox box, Button toggle) Secret(string field, int y) {
            var box = new TextBox {
                ReadOnly = true, ShortcutsEnabled = false, UseSystemPasswordChar = true,
                Location = new Point(24, y), Width = 502, Font = mono, TabStop = false
            };
            var toggle = new Button { Text = "显示 20 秒", Location = new Point(538, y - 2), Size = new Size(121, 35) };
            void Hide() {
                box.UseSystemPasswordChar = true;
                box.Text = "************";
                toggle.Text = "显示 20 秒";
            }
            reveal.Add(Hide);
            toggle.Click += (_, _) => {
                bool visible = !box.UseSystemPasswordChar;
                HideAll();
                if (visible || picker.SelectedIndex < 0) return;
                box.Text = accounts[picker.SelectedIndex].GetProperty(field).GetString();
                box.UseSystemPasswordChar = false;
                toggle.Text = "立即隐藏";
                timer.Start();
            };
            form.Controls.Add(box);
            form.Controls.Add(toggle);
            return (box, toggle);
        }
        void HideAll() {
            timer.Stop();
            foreach (var hide in reveal) hide();
        }
        Secret("password", 136);
        var seed = Secret("totp", 275);
        const string retry = "剪贴板正忙，正在重试清除。";
        clipboard.Expired += done => status.Text = done ? "本次复制已到期。" : retry;
        copy.Click += (_, _) => {
            HideAll();
            if (picker.SelectedIndex < 0) return;
            status.Text = clipboard.Copy(accounts[picker.SelectedIndex].GetProperty("password").GetString())
                ? "已复制，请在 30 秒内粘贴。换号或关闭窗口会提前清除。"
                : "未能安全复制，请稍后重试。";
        };
        picker.SelectedIndexChanged += (_, _) => {
            HideAll();
            status.Text = clipboard.ClearIfOwned() ? "仅在可信设备上复制，30 秒后自动清除。" : retry;
            bool admin = picker.SelectedIndex == 0;
            factor.Visible = seed.box.Visible = seed.toggle.Visible = admin;
            hint.Text = admin
              ? "在本人验证器中手动输入设置密钥，选择基于时间的 6 位验证码，每 30 秒更新。首次登录后需修改密码，改密时请等待下一组验证码。请勿分享管理员信息。"
              : "首次登录时需要修改初始密码。请仅向对应学生单独交付本人的账号与初始密码。修改后，这里的初始密码会失效。";
        };
        picker.SelectedIndex = 1;
        timer.Tick += (_, _) => HideAll();
        form.Deactivate += (_, _) => HideAll();
        form.FormClosing += (_, e) => {
            HideAll();
            if (!clipboard.ClearIfOwned() && e.CloseReason == CloseReason.UserClosing) {
                status.Text = retry;
                e.Cancel = true;
            }
        };
        form.ShowDialog();
    }
}
