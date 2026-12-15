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


def _wordmark():
    # 4x transparent PNG of the 92-unit "间" viewBox in ui/Wordmark.tsx.
    # Embedded as a MIME resource so opening the email never fetches artwork.
    import base64
    return base64.b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAFwAAABcCAYAAADj79JYAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAQ/SURB'
        'VHic7Z3NbxtFGId/v42brpFApbHBkY0IFIU2UiUkuHDghCgIBEIICvkTONB/gI9DpQpRIUHVQzm0ghMF5RYkUM5w4IAq'
        'QG1QIj4ODoRttwUpgJ344+XQqopjj+v12u9uN+9z3Hdm3smTyezseD0BDCPLcNCC8vxsARN4EC38yi9Ww/F2K7v0FS6v'
        'zJZRw2lAngBQ2BYKAX6NPN7gwurv4+9mdnAKlxdmX0NbzgDY16f+3/D4OhdXPxtP97JHT+E3ZJ8fuBWP8/2kTxXulSH7'
        'lxpI/gdIIMA64f0E4rsJtpeCIPgtUjs7L8hLh6ax1boEyN0RmrkGj4e5uPJHr2gWhLsgcN7zJt++fLn6yyDlva4rW82P'
        'o8kGANkPkbPR6mQDAebb0vixWCwdHaR8xwiXFw/OoNmK9CfSQX7PNBeW/9x5OcsjfDsE5sMw6Hs/6xzhLZZiZWw04tW/'
        '3SHPFYuVh/oV2TGltOIJa3u7WriI3CFonuhXplO4n/s2Vsa9E9/Hqp8BROTlUqk044p3CL8x/wZD5gp6zd+7EK/RwqvO'
        'YNcV4pPh8vCj4eplDwKPumI9hHsnQFQjZqjigQPvDte9THLAFegSzsWVDYDHorXPYzz91eZwfcseIphyxWwvpQ/F4kyp'
        'zfoRirwngigrsI2rYXBXr4DtFg5AsVg62hb5PEqdq2HQ063thw9AuVyeqm82I/3MsYXvdqJuT7iEd69SjLFiwpUx4cqY'
        'cGVMuDI5V2BUd2WjExvhyphwZZxTyjipVCr5er15XIBnAbkPwJ1KqTcAVgl86fu5d9bW1mpKeW+iLrxSqeRr9eYFQA5q'
        '577+i5U5AeZq9eZzAOa0O6A+pdQ2G28mJHsHcqhwT+m4dlb9OVx4RD2nA2njGe2cCdw05WH9nE76vtIwDpJYpfTcmE+G'
        'qG+YxceWhcqYcGVMuDKJPPgMQty9mbS+QGojXBkTrowJV8aEK2PClTHhyqR2WZjWZV1cbIQrY8KVMeHKmHBlTLgyJlwZ'
        'E66MCVcmtQ8+th9ujAQTrowJV8aEK2PClTHhyqR2WZjWZV1cbIQrY8KVMeHKJCCc1/RzutDvSxIj/OcEcrpQ74u6cIKp'
        'OT3Io3yqnlM7YRiuf0BwVTtvN1y+ciU4pZ01kZum7+ceIfg+wOXr351UYwPgJYIn837uMcW8N3HuOdt37TuxE4FuU0y4'
        'MiZcGROujAkfgHK57DzaNComfAC2tlpPjqqt1O6Hp4FC4f5p8TafEpGTo2pzVwu/1dpaUAfaQNRPQkjWXTGbUsaByF+u'
        'kAkfAwKacE1IXHTFTPgYIGTJFTPhI4ZkTfbvW3DFTfioIc6EKyvOLWcTPkqIi/5k7q1+RUz4iCDxA/3Jp291+KQJjwmB'
        'f0h86O/d83hYrfb8f6LbcT5pZv0TnGEg8S+AdQirAC6I533jT3pLSRypahiGYejzPyXzNCWei355AAAAAElFTkSuQmCC'
    )


def _registration_html(code, mark):
    # Keep the six digits in one text node. The table layout, inline colours
    # and alt text also work without media queries, gradients or images.
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<title>课间 · 验证邮箱</title>
<style>
@media only screen and (max-width:480px) {{
  .outer {{padding:16px 10px!important}}
  .inset {{padding-left:22px!important;padding-right:22px!important}}
  .digits {{font-size:34px!important;letter-spacing:5px!important;padding-left:5px!important}}
  .copy {{font-size:15px!important}}
  .brand {{font-size:22px!important}}
  .sheet {{width:78px!important}}
}}
</style>
</head>
<body style="margin:0;padding:0;background-color:#f1f5fc;color:#131417;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">
请回到课间注册页完成邮箱验证。验证码仅供本人使用，请勿转发。</div>
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" bgcolor="#f1f5fc">
<tr><td class="outer" align="center" style="padding:36px 14px">
<!--[if mso]><table role="presentation" width="536" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" bgcolor="#ffffff"
 style="max-width:536px;border-radius:26px;border:1px solid #e3eafa;box-shadow:0 12px 32px #dfe7f7;
 font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">
<tr><td class="inset" bgcolor="#dceaff" style="border-radius:25px 25px 0 0;padding:0 36px;
 background-color:#dceaff;background-image:radial-gradient(ellipse 88% 130% at 5% -58%,transparent 90%,#ffffffaa 96%,transparent 100%),linear-gradient(112deg,#dcf5ff,#baddff 42%,#d4d6ff 76%,#fae3f0)">
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
<tr><td height="108" valign="middle" nowrap style="height:108px;white-space:nowrap;color:#131417">
<span class="brand" style="font-size:24px;font-weight:750;line-height:30px;vertical-align:middle">课<img
 src="cid:{mark}" width="23" height="23" alt="间" style="border:0;vertical-align:-3px;font-size:22px;color:#131417"></span>
<span style="display:inline-block;vertical-align:middle;font-size:12px;line-height:20px;color:#354059;margin-left:5px;font-weight:500">Classroom OS</span>
</td><td width="5%"></td><td class="sheet" width="106" valign="bottom" style="width:106px;padding:0;vertical-align:bottom">
<table role="presentation" aria-hidden="true" width="100%" border="0" cellpadding="0" cellspacing="0" style="border-radius:12px 12px 0 0;background-color:#ffffff;padding:14px 13px 0;box-shadow:-5px -5px 0 #eaf2ff,-10px -10px 0 #ffffff80">
<tr><td height="58" valign="top" style="height:58px;vertical-align:top">
<div style="height:6px;line-height:6px;font-size:1px;border-radius:4px;background:#0864de;width:43%">&nbsp;</div>
<div style="height:4px;line-height:4px;font-size:1px;border-radius:3px;background:#d8e1f1;margin-top:10px">&nbsp;</div>
<div style="height:4px;line-height:4px;font-size:1px;border-radius:3px;background:#d8e1f1;margin-top:7px">&nbsp;</div>
<div style="height:4px;line-height:4px;font-size:1px;border-radius:3px;background:#d8e1f1;margin-top:7px;width:66%">&nbsp;</div>
</td></tr></table>
</td></tr></table></td></tr>
<tr><td class="inset" style="padding:32px 36px 30px">
<h1 style="margin:0;font-size:26px;line-height:36px;letter-spacing:-0.5px;font-weight:700;color:#131417">验证你的邮箱</h1>
<p class="copy" style="margin:8px 0 22px;font-size:16px;line-height:26px;color:#414b60">在课间注册页输入以下验证码，完成账号注册。</p>
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
<tr><td bgcolor="#eff5ff" align="center" style="padding:19px 0 17px;border-radius:16px;border:1px solid #dae8ff;background-color:#eff5ff">
<div dir="ltr" class="digits" style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',monospace;font-size:42px;font-weight:700;line-height:52px;letter-spacing:8px;padding-left:8px;color:#065bce;white-space:nowrap;user-select:all;-webkit-user-select:all">{code}</div>
<p style="margin:4px 0 0;font-size:13px;line-height:22px;color:#495975">有效期以注册页面为准</p>
</td></tr></table>
<p style="margin:23px 0 0;font-size:14px;line-height:24px;color:#414b60">请只在 <a href="https://class.mumao.cc/" style="color:#065fda;font-weight:600;text-decoration:none">class.mumao.cc</a> 输入验证码。请勿将验证码告诉他人，包括自称课间工作人员的人。</p>
<p style="margin:22px 0 0;border-top:1px solid #e3e8f2;padding-top:18px;font-size:13px;line-height:22px;color:#57647b">如果你没有申请注册，请忽略此邮件。</p>
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>"""


def message(address, code):
    validate(address, code)
    mail = EmailMessage(policy=SMTP)
    mail['From'] = formataddr(('课间', SENDER))
    mail['To'] = address
    mail['Date'] = formatdate(usegmt=True)
    mail['Message-ID'] = make_msgid(domain='notify.mumao.cc')
    mail['Subject'] = '课间｜邮箱注册验证码'
    mail.set_content(f'你正在注册课间账号。\n\n验证码是 {code}，有效期以注册页面为准。\n\n'
                     '请只在 https://class.mumao.cc/ 输入。请勿将验证码告诉他人，包括自称课间工作人员的人。\n'
                     '如果你没有申请注册，请忽略此邮件。')
    cid = make_msgid(domain='notify.mumao.cc')
    mail.add_alternative(_registration_html(code, cid[1:-1]), subtype='html')
    html = mail.get_payload()[-1]
    html.add_related(_wordmark(), maintype='image', subtype='png', cid=cid, disposition='inline')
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
