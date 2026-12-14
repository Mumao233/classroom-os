"""Pure input checks shared by configuration, admission and the isolated provider.

These functions never use the network. A syntactically valid host still needs
DNS and address checks in the provider process before opening a connection.
"""
import re


DEFAULT_URLS = {
    'asr': 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
    'ai': 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
}
DEFAULT_MODELS = {
    'asr': ('fun-asr-realtime', 'fun-asr-realtime-2026-02-28'),
    'ai': ('qwen-plus', 'qwen-flash'),
}
_SCHEME = {'asr': 'wss', 'ai': 'https'}
_ENDPOINT = re.compile(r'(wss|https)://([a-z0-9.-]{1,253})/([A-Za-z0-9._~:/-]+)')
_LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')
_LOCAL = frozenset(('localhost', 'local', 'internal', 'localdomain', 'lan', 'home',
                    'corp', 'invalid', 'test', 'onion', 'arpa'))


def valid_url(kind, api_url):
    if type(kind) is not str or type(api_url) is not str or len(api_url) > 512:
        return False
    match = _ENDPOINT.fullmatch(api_url)
    if not match or match[1] != _SCHEME.get(kind):
        return False
    labels = match[2].split('.')
    return (len(labels) > 1 and labels[-1] not in _LOCAL
            and bool(re.fullmatch(r'[a-z]{2,63}', labels[-1]))
            and all(_LABEL.fullmatch(label) for label in labels)
            and all(part not in ('', '.', '..') for part in match[3].split('/')))


def valid_model(model):
    return type(model) is str and bool(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}', model))


def valid_key(key, api_url):
    if (type(key) is not str or not 16 <= len(key) <= 512
            or not any(valid_url(kind, api_url) for kind in _SCHEME) or key in api_url):
        return False
    if api_url.split('/')[2] == 'dashscope.aliyuncs.com':
        return bool(re.fullmatch(r'sk-(?!sp-)[A-Za-z0-9._-]{13,509}', key))
    return bool(re.fullmatch(r'[A-Za-z0-9._~+/-]+={0,2}', key))
