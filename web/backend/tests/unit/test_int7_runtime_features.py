import pytest

from classroom_web.entrypoints.runtime_config import ConfigurationError, Features


LEGACY = dict(qa=False, review=False, sync=False, capture=False, asr=False, filetrans=False)


@pytest.mark.parametrize(('overrides', 'expected'), [
    ({}, (False, False)), ({'trust_device': True}, (True, False)),
    ({'account_deletion': True}, (False, True)),
    ({'trust_device': True, 'account_deletion': True}, (True, True)),
])
def test_legacy_and_explicit_offline_features(overrides, expected):
    features = Features.from_settings({**LEGACY, **overrides})
    assert (features.trust_device, features.account_deletion) == expected


@pytest.mark.parametrize('setting', ['trust_device', 'account_deletion'])
@pytest.mark.parametrize('value', [1, 'false', None])
def test_optional_features_still_require_json_booleans(setting, value):
    with pytest.raises(ConfigurationError, match=setting):
        Features.from_settings({**LEGACY, setting: value})


def test_only_int7_fields_may_be_omitted():
    with pytest.raises(ConfigurationError, match='features.review is required'):
        Features.from_settings({k: v for k, v in LEGACY.items() if k != 'review'})
