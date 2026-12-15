"""DirectMail boundaries. No real mailbox or externally reachable listener."""
import json
from pathlib import Path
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
        parts = list(content.iter_parts())
        assert len(parts) == 2
        for part in parts:
            assert '000007' in part.get_content() and '有效期以注册页面为准' in part.get_content()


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
