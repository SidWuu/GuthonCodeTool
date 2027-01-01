"""Cross-project storage and legacy identity exclusions used by every resolver."""

from pathlib import Path, PurePosixPath, PureWindowsPath
import tempfile
import unittest
from unittest.mock import patch

from common import workspace_registry as registry
from common.runtime_paths import runtime_home_context


class WorkspaceConflictTests(unittest.TestCase):
    def test_provider_paths_ambiguity_and_diagnostic_order(self):
        with tempfile.TemporaryDirectory() as directory, runtime_home_context(directory):
            root = Path(directory).resolve()
            shared = root / 'shared'
            entries = {
                'leaf': {'paths': {'checkoutPath': str(shared / 'a' / 'code')}},
                'sibling': {'paths': {'runtimeDir': str(shared / 'b')}},
                'other': {'paths': {'docsDir': str(root / 'other')}},
                'case': {'paths': {'contextDir': str(root / 'OTHER')}},
                'parent': {'root': str(shared / 'a')},
                'above': {'root': str(shared)},
                'invalid': {'sourceMode': 'unknown'},
                'free': {},
            }
            config = {'_configuration': {'schemaVersion': 3}, 'workspaces': {
                key: {'name': key, 'sourceMode': 'api', **value} for key, value in entries.items()
            }}
            errors = []
            valid = registry.list_workspaces(config, errors=errors)
            self.assertEqual([w['workspaceKey'] for w in valid], ['free'])
            self.assertEqual([d['workspaceKey'] for d in errors],
                             ['invalid', 'leaf', 'parent', 'above', 'sibling', 'other', 'case'])
            self.assertEqual([d['code'] for d in errors], ['CONFIG_INVALID'] + ['CONFIG_AMBIGUOUS'] * 6)
            with self.assertRaisesRegex(SystemExit, 'Workspace identities or storage paths overlap'):
                registry.resolve_workspace(config, 'leaf')
            with self.assertRaises(SystemExit) as raised:
                registry.list_workspaces(config, strict=True)
            self.assertEqual(str(raised.exception), '; '.join(
                d['workspaceKey'] + ': ' + d['message'] for d in errors
            ))
            # No result survives a config change in a later request.
            del config['workspaces']['parent'], config['workspaces']['above']
            self.assertEqual(registry.resolve_workspace(config, 'leaf')['checkoutPath'], shared / 'a' / 'code')

    def test_multiple_source_roots_and_platform_path_comparison(self):
        for path_type, anchor in [(PurePosixPath, '/var'), (PureWindowsPath, 'D:/Data')]:
            with self.subTest(paths=path_type):
                root = path_type(anchor)
                names = ['multi', 'nested', 'similar', 'owner']
                records = {
                    name: dict(workspaceKey=name, id=name, name=name, root=root / name,
                               contextDir=root / name / 'context', runtimeDir=root / name / 'runtime',
                               docsDir=root / name / 'docs', sourceRoots=[{'path': root / name / 'checkout'}])
                    for name in names
                }
                records['multi']['sourceRoots'].extend([
                    {'path': root / 'multi' / 'checkout'}, {'path': root / 'external' / 'child'},
                ])
                records['nested']['runtimeDir'] = root / 'external'
                records['similar']['sourceRoots'] = [{'path': root / 'external-copy'}]
                records['owner']['sourceRoots'] = [{'path': root / 'multi' / 'checkout' / 'file'}]
                errors = []
                with patch.object(registry, '_workspace', side_effect=lambda config, key, item, legacy: item):
                    kept = registry.list_workspaces({'workspaces': records}, errors=errors)
                self.assertEqual([v['workspaceKey'] for v in kept], ['similar'])
                self.assertEqual([v['workspaceKey'] for v in errors], ['multi', 'nested', 'owner'])

    def test_duplicate_ids_excluded_only_in_legacy_configuration(self):
        with tempfile.TemporaryDirectory() as directory, runtime_home_context(directory):
            config = {'_configuration': {'format': 'legacy-yaml'},
                      'products': {'products': {'shared': {'name': 'first'}}},
                      'projects': {'projects': {'shared': {'name': 'second'}}}}
            errors = []
            self.assertEqual(registry.list_workspaces(config, errors=errors), [])
            self.assertEqual([v['workspaceKey'] for v in errors], ['products.shared', 'projects.shared'])
            self.assertEqual([v['code'] for v in errors], ['CONFIG_AMBIGUOUS'] * 2)
            unified = {'_configuration': {'schemaVersion': 3}, 'workspaces': {
                name: {'name': name, 'identity': {'id': 'shared'}, 'sourceMode': 'database'}
                for name in ('first', 'second')
            }}
            self.assertEqual(len(registry.list_workspaces(unified, strict=True)), 2)

    def test_legacy_numeric_and_quoted_id_report_one_ambiguous_key(self):
        with tempfile.TemporaryDirectory() as directory, runtime_home_context(directory):
            config = {'_configuration': {'format': 'legacy-yaml'},
                      'products': {'products': {1: {'name': 'numeric'}, '1': {'name': 'quoted'}}},
                      'projects': {'projects': {}}}
            errors = []
            self.assertEqual(registry.list_workspaces(config, errors=errors), [])
            self.assertEqual([(e['workspaceKey'], e['name'], e['code']) for e in errors],
                             [('products.1', 'numeric', 'CONFIG_AMBIGUOUS')])
            with self.assertRaises(SystemExit) as raised:
                registry.list_workspaces(config, strict=True)
            self.assertEqual(str(raised.exception).count('products.1:'), 1)
