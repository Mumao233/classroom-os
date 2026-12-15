"""One private Unix listener, one fixed DirectMail sender, one registration template.

Only this worker can read its systemd SMTP credential. The HTTP process sends
an address and a code, never arbitrary headers, body, URLs or credentials.
"""
from email.message import EmailMessage
from email.policy import SMTP
from email.utils import formataddr, formatdate, make_msgid
import json
import os
from pathlib import Path
import re
import smtplib
import socket
import ssl
import sys


LISTENER = '/run/classroom-mail.sock'
SENDER = 'class@notify.mumao.cc'
HOST = 'smtpdm.aliyun.com'
MAX_BYTES = 320


def validate(address, code):
    if (not isinstance(address, str) or not 3 <= len(address) <= 254 or address.count('@') != 1
            or not isinstance(code, str) or not re.fullmatch('[0-9]{6}', code)):
        raise ValueError('invalid verification message')
    local, domain = address.split('@')
    if (len(local) > 64 or not re.fullmatch(r'[a-zA-Z0-9_+%-]+(?:\.[a-zA-Z0-9_+%-]+)*', local)
            or '.' not in domain or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label)
                                           for label in domain.split('.'))):
        raise ValueError('invalid verification recipient')


def message(address, code):
    validate(address, code)
    mail = EmailMessage(policy=SMTP)
    mail['From'] = formataddr(('课间', SENDER))
    mail['To'] = address
    mail['Date'] = formatdate(usegmt=True)
    mail['Message-ID'] = make_msgid(domain='notify.mumao.cc')
    mail['Subject'] = '课间｜邮箱注册验证码'
    mail.set_content(f'你正在注册课间账号。\n\n验证码是 {code}，有效期以注册页面为准。\n\n'
                     '请只在 https://class.mumao.cc/ 输入。请勿分享验证码。\n'
                     '如果你没有申请注册，请忽略此邮件。')
    mail.add_alternative(f"""<!doctype html><html lang="zh-CN"><body style="margin:0;background:#eff5ff;color:#18263e">
<div style="max-width:480px;margin:24px auto;background:#fff;padding:30px;border-radius:20px;font:16px/1.7 sans-serif">
<b style="font-size:21px">课间</b><h1 style="font-size:22px">验证你的邮箱</h1>
<p>你正在注册课间账号。请输入以下验证码，有效期以注册页面为准。</p>
<div style="padding:15px;background:#f2f7ff;color:#1356b4;letter-spacing:6px;text-align:center;
font:bold 32px monospace;border-radius:12px">{code}</div>
<p>请只在 https://class.mumao.cc/ 输入。请勿分享验证码。</p>
<p style="color:#53657e;font-size:14px">如果你没有申请注册，请忽略此邮件。</p>
</div></body></html>""", subtype='html')
    return mail


def deliver(address, code, password):
    mail = message(address, code)
    with smtplib.SMTP_SSL(HOST, 465, timeout=6, context=ssl.create_default_context()) as client:
        if client.login(SENDER, password)[0] != 235 or client.send_message(mail, SENDER, [address]):
            raise RuntimeError('mail not accepted')


class MailClient:
    def send_verification(self, address, code):
        validate(address, code)
        body = json.dumps([address, code], separators=(',', ':')).encode('ascii')
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
            stream.settimeout(15)
            stream.connect(LISTENER)
            stream.sendall(body)
            stream.shutdown(socket.SHUT_WR)
            return stream.recv(1) == b'1'


def accept_one(stream, password):
    body = bytearray()
    stream.settimeout(2)
    while True:
        chunk = stream.recv(MAX_BYTES + 1 - len(body))
        if not chunk:
            break
        body.extend(chunk)
        if len(body) > MAX_BYTES:
            raise ValueError('oversized mail request')
    fields = json.loads(body.decode('ascii'))
    if type(fields) is not list or len(fields) != 2:
        raise ValueError('invalid message')
    deliver(*fields, password)
    stream.sendall(b'1')


def main():
    if (len(sys.argv) != 1 or sys.platform != 'linux' or os.geteuid() == 0
            or os.getenv('LISTEN_FDS') != '1' or os.getenv('LISTEN_PID') != str(os.getpid())):
        raise RuntimeError('systemd socket required')
    password = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'smtp').read_text('ascii')
    if not re.fullmatch('[A-Za-z0-9]{10,20}', password):
        raise RuntimeError('missing credential')
    with socket.socket(fileno=3) as listener:
        if (listener.family != socket.AF_UNIX or listener.getsockname() != LISTENER
                or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)):
            raise RuntimeError('incorrect listener')
        while True:
            with listener.accept()[0] as stream:
                try:
                    accept_one(stream, password)
                except Exception:
                    # EOF, including after an uncertain SMTP outcome, is a failure. No retries.
                    continue


if __name__ == '__main__':
    main()
