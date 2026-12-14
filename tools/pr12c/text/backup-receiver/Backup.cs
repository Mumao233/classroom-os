// Offline CTB1 and CTB2 receiver. No extraction, subprocess, network or secret-export API.
using System;
using System.Buffers.Binary;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace ClassroomBeta;

public static class Backup
{
    const string Schema = "classroom-text-backup-CTB1";
    const string PrivateFile = "backup.dpapi";
    const int HeaderSize = 8 + 32 + 512 + 12;
    const int MiB = 1024 * 1024;
    const int Limit = 256 * MiB;
    const int Chunk = 128 * 1024;
    const int TagSize = 16;

    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;

    static void Require(bool value)
    {
        if (!value) throw new InvalidDataException("Invalid backup");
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

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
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
        Require(synthetic ? dir.Name == "backup-synthetic" :
            dir.Name != "backup-synthetic" && String.Equals(volume.Name, @"J:\", StringComparison.OrdinalIgnoreCase));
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

    public static void Initialize(string path, bool synthetic)
    {
        var dir = Folder(path, synthetic, true);
        using var rsa = RSA.Create(4096);
        var publicKey = rsa.ExportSubjectPublicKeyInfo();
        Require(rsa.KeySize == 4096 && rsa.ExportParameters(false).Exponent.AsSpan().SequenceEqual(new byte[] { 1, 0, 1 }));
        var secret = rsa.ExportPkcs8PrivateKey();
        try {
            Write(dir, PrivateFile, ProtectedData.Protect(secret, Entropy(synthetic), DataProtectionScope.CurrentUser));
        } finally { CryptographicOperations.ZeroMemory(secret); }
        var pin = Convert.ToHexString(SHA256.HashData(publicKey)).ToLowerInvariant();
        Write(dir, "backup.der", publicKey);
        Write(dir, "backup.sha256", Encoding.ASCII.GetBytes(pin));
    }

    static byte[] Unwrap(DirectoryInfo dir, bool synthetic, ReadOnlySpan<byte> wrapped, byte[] recipient)
    {
        using var rsa = RSA.Create();
        byte[] key = ProtectedData.Unprotect(Read(dir, PrivateFile, 8192), Entropy(synthetic), DataProtectionScope.CurrentUser);
        try {
            rsa.ImportPkcs8PrivateKey(key, out int used);
            Require(used == key.Length && rsa.KeySize == 4096 &&
                CryptographicOperations.FixedTimeEquals(rsa.ExportSubjectPublicKeyInfo(), recipient));
        } finally { CryptographicOperations.ZeroMemory(key); }
        return rsa.Decrypt(wrapped, RSAEncryptionPadding.OaepSHA256);
    }

    // Same ordered records and size bounds as recovery/archive.py. CTB2 adds the offline KEK.
    // CTB1 does not store filenames. Never interpret content as paths or SQL.
    static void Records(ReadOnlySpan<byte> data, bool offline)
    {
        (int min, int max)[] sizes = {
            (1, 4 * MiB), (5, Limit), (32, 32), (32, 32), (32, 32),
            (1, 64 * MiB), (1, 4096), (36, 36), (1, MiB)
        };
        if (offline) Array.Resize(ref sizes, sizes.Length + 1);
        if (offline) sizes[^1] = (32, 32);
        foreach (var (min, max) in sizes) {
            int size = 0;
            while (true) {
                Require(data.Length >= 4);
                uint count = BinaryPrimitives.ReadUInt32BigEndian(data);
                data = data[4..];
                if (count == 0) break;
                Require(count <= Chunk && count <= data.Length && count <= max - size);
                size += (int)count;
                data = data[(int)count..];
            }
            Require(size >= min);
        }
        Require(data.IsEmpty);
    }

    public static string Verify(string path, bool synthetic, string archive, string expected)
    {
        Require(Regex.IsMatch(expected, @"\A[0-9a-fA-F]{64}\z"));
        var dir = Folder(path, synthetic, false);
        Require(String.Equals(Path.GetDirectoryName(archive), dir.FullName, StringComparison.OrdinalIgnoreCase)
            && Regex.IsMatch(Path.GetFileName(archive), @"\A[a-zA-Z0-9][a-zA-Z0-9_.-]{0,180}\.ctb\z")
            && String.Equals(Path.GetFullPath(archive), archive, StringComparison.OrdinalIgnoreCase));
        // Authenticate exactly the bytes held here using the digest pinned
        // independently of the transfer. Never read a digest from the archive.
        byte[] blob = Read(dir, Path.GetFileName(archive), Limit);
        Require(blob.Length > HeaderSize + TagSize &&
            CryptographicOperations.FixedTimeEquals(SHA256.HashData(blob), Convert.FromHexString(expected)));
        var header = blob.AsSpan(0, HeaderSize);
        bool offline = header[..8].SequenceEqual("CSTXBKP2"u8);
        Require(offline || header[..8].SequenceEqual("CSTXBKP1"u8));
        byte[] recipient = Read(dir, "backup.der", 1024);
        byte[] pin = SHA256.HashData(recipient);
        Require(CryptographicOperations.FixedTimeEquals(pin, header.Slice(8, 32)) &&
            CryptographicOperations.FixedTimeEquals(Read(dir, "backup.sha256", 64),
                Encoding.ASCII.GetBytes(Convert.ToHexString(pin).ToLowerInvariant())));
        var ciphertext = blob.AsSpan(HeaderSize, blob.Length - HeaderSize - TagSize);
        byte[] aes = Unwrap(dir, synthetic, header.Slice(40, 512), recipient);
        try {
            Require(aes.Length == 32);
            using var cipher = new AesGcm(aes, TagSize);
            byte[] clear = new byte[ciphertext.Length];
            try {
                cipher.Decrypt(header[^12..], ciphertext, blob.AsSpan(blob.Length - TagSize), clear, header);
                Records(clear, offline);
                return offline ? "CTB2" : "CTB1";
            } finally { CryptographicOperations.ZeroMemory(clear); }
        } finally { CryptographicOperations.ZeroMemory(aes); }
    }
}
