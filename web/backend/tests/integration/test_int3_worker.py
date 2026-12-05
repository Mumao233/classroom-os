"""Account activation and reset through the synthetic worker mailbox and real PG."""
import json

from classroom_web.infrastructure.auth_mail import AuthMailDispatcher
from classroom_web.infrastructure.synthetic_delivery import SyntheticMailbox
from test_auth_mail import mail
from test_authentication import BASE, auth, post
from test_identity import identity


def test_worker_delivers_activation_outside_http(identity, tmp_path):
    email = 'int3-activation@example.test'
    invitation = identity.service.create_invitation(identity.admin_principal)
    identity.service.register(email, 'Synthetic-Int3-password-01', invitation.token)
    mailbox = SyntheticMailbox(tmp_path, 'https://testserver')
    assert identity.service.dispatch_mail(mailbox)
    assert not identity.service.dispatch_mail(mailbox)
    message_file, = tmp_path.glob('*.json')
    message = json.loads(message_file.read_bytes())
    assert message['purpose'] == 'verify'
    assert message['email'] == email
    assert message['link'] == 'https://testserver/verify-email#token=' + message['token']
    assert identity.service.activate(message['token'])


def test_restarted_mail_worker_delivers_reset_once_without_public_token(mail, tmp_path):
    account, cipher, repository = mail
    mailbox = SyntheticMailbox(tmp_path, 'https://testserver')
    csrf = account.client.get(BASE + '/auth/csrf').json()['csrf_token']
    response = post(account, '/auth/password/forgot', {'email': account.email}, csrf)
    assert response.status_code == 202
    assert AuthMailDispatcher(repository, cipher, mailbox).dispatch_once()['sent'] == 1
    assert AuthMailDispatcher(repository, cipher, mailbox).dispatch_once()['claimed'] == 0
    message_file, = tmp_path.glob('*.json')
    message = json.loads(message_file.read_bytes())
    assert message['purpose'] == 'reset'
    assert message['email'] == account.email
    assert message['token'] not in response.text
    assert message['link'] == 'https://testserver/reset-password#token=' + message['token']
    body = {'token': message['token'], 'new_password': 'Synthetic-Int3-password-02'}
    assert post(account, '/auth/password/reset', body, csrf).status_code == 200
    assert post(account, '/auth/password/reset', body, csrf).status_code == 401


def test_recipient_outside_test_is_dropped_once_and_does_not_hold_the_queue(identity, tmp_path):
    mailbox = SyntheticMailbox(tmp_path, 'https://testserver')
    for email in ('int3-outside@example.com', 'int3-inside@example.test'):
        invitation = identity.service.create_invitation(identity.admin_principal)
        identity.service.register(email, 'Synthetic-Int3-password-01', invitation.token)
    assert identity.service.dispatch_mail(mailbox) and identity.service.dispatch_mail(mailbox)
    assert not identity.service.dispatch_mail(mailbox)
    message_file, = tmp_path.glob('*.json')
    assert json.loads(message_file.read_bytes())['email'] == 'int3-inside@example.test'
