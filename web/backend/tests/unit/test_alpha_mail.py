"""DirectMail boundaries. No real mailbox or externally reachable listener."""
from email import policy
from email.parser import BytesParser
import json
from pathlib import Path
import re
import socket
import ssl
from unittest.mock import patch

import pytest


@pytest.fixture
def mail(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[4]))
    from tools.pr12c.alpha import registration_mail
    return registration_mail


def test_template_and_single_destination(mail):
    recipient = 'new+student@example.org'
    app, worker = socket.socketpair()
    with app, worker, patch.object(mail.smtplib, 'SMTP_SSL') as smtp:
        client = smtp.return_value.__enter__.return_value
        client.login.return_value = (235, b'OK')
        client.send_message.return_value = {}
        app.sendall(json.dumps([recipient, '000007']).encode())
        app.shutdown(socket.SHUT_WR)
        mail.accept_one(worker, 'synthetic')
        assert app.recv(1) == b'1'
        assert smtp.call_args.args == ('smtpdm.aliyun.com', 465)
        tls = smtp.call_args.kwargs['context']
        assert tls.check_hostname and tls.verify_mode == ssl.CERT_REQUIRED
        client.login.assert_called_once_with('class@notify.mumao.cc', 'synthetic')
        content, sender, recipients = client.send_message.call_args.args
        assert sender == mail.SENDER and recipients == [recipient]
        assert str(content['To']) == recipient and not content['Cc'] and not content['Bcc']
        assert '000007' not in content['Subject']
        raw = content.as_bytes()
        assert len(raw) < 24000
        decoded = BytesParser(policy=policy.default).parsebytes(raw)
        assert not any(part.defects for part in decoded.walk())
        assert [part.get_content_type() for part in decoded.walk()] == [
            'multipart/alternative', 'text/plain', 'multipart/related', 'text/html', 'image/png']
        assert not list(decoded.iter_attachments())
        plain = decoded.get_body(('plain',)).get_content()
        html = decoded.get_body(('html',)).get_content()
        for text in plain, html:
            assert text.count('000007') == 1 and '有效期以注册页面为准' in text
            assert '如果你没有申请注册' in text and '请勿将验证码告诉他人' in text
            assert recipient not in text
        assert '>000007</div>' in html and 'class="digits"' in html
        assert '000007' not in html.split('<body', 1)[0] and '000007' not in html.split('</div>', 1)[0]
        assert 'linear-gradient' in html and 'bgcolor=' in html and 'alt="间"' in html
        mark = next(p for p in decoded.walk() if p.get_content_type() == 'image/png')
        assert mark.get_content_disposition() == 'inline'
        assert mark.get_content().startswith(b'\x89PNG\r\n\x1a\n')
        assert re.findall(r'src="([^"]+)"', html) == ['cid:' + mark['Content-ID'][1:-1]]
        assert re.findall(r'href="([^"]+)"', html) == ['https://class.mumao.cc/']
        assert not re.search(r'<(script|iframe|form|svg)\b|url\s*\(', html, re.I)


def test_separate_messages_never_share_artwork_ids(mail):
    a, b = [mail.message('first@example.org', '001200') for _ in range(2)]
    assert a['Message-ID'] != b['Message-ID']
    assert a.get_payload()[-1].get_payload()[1]['Content-ID'] != b.get_payload()[-1].get_payload()[1]['Content-ID']


def test_unconfirmed_delivery_no_retries(mail):
    with patch.object(mail.smtplib, 'SMTP_SSL') as smtp:
        client = smtp.return_value.__enter__.return_value
        client.login.return_value = (235, b'OK')
        client.send_message.side_effect = TimeoutError()
        with pytest.raises(TimeoutError):
            mail.deliver('new@example.org', '012345', 'synthetic')
        assert smtp.call_count == client.send_message.call_count == 1


@pytest.mark.parametrize('payload', [
    ['a@x.example\r\nBcc: b@x.example', '123456'], ['a@x.example,b@x.example', '123456'],
    ['a@x.example', '１２３４５６'], ['a@x.example', '123456', 'anything'],
    ['a@x.example', '1\n23456'], ['a' * 322, '000000'], {'a': 1, 'b': 2},
])
def test_invalid_mail_closed(mail, payload):
    app, worker = socket.socketpair()
    with app, worker, patch.object(mail.smtplib, 'SMTP_SSL') as smtp:
        app.sendall(json.dumps(payload).encode())
        app.shutdown(socket.SHUT_WR)
        with pytest.raises(ValueError):
            mail.accept_one(worker, 'synthetic')
        smtp.assert_not_called()
