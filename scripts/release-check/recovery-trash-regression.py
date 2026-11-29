"""Prove the pending-Trash recovery race and its correction on the same runner."""
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import time

OUT = pathlib.Path('work/release-check/evidence').resolve()
source = pathlib.Path('src/nostr/auth.ts')
candidate = source.read_bytes()
baseline = '385ce152fc01c69c1df55b00961e40cc5907342c'
results = []

try:
    for label in ('red', 'green'):
        source.write_bytes(subprocess.check_output(['git', 'show', baseline + ':' + str(source)])
                           if label == 'red' else candidate)
        command = ['pnpm', 'exec', 'playwright', 'test', 'e2e/recovery-phrase.spec.ts',
                   '--project=chromium', '--retries=0', '--reporter=json',
                   '-g', 'waits for pending private Trash']
        start = time.monotonic()
        with (OUT / ('recovery-trash-' + label + '.json')).open('wb') as report, (OUT / ('recovery-trash-' + label + '.log')).open('wb') as log:
            status = subprocess.run(command, stdout=report, stderr=log).returncode
        report = json.loads((OUT / ('recovery-trash-' + label + '.json')).read_text())
        stats = report['stats']
        result = {'label': label, 'exit': status, 'stats': stats, 'seconds': round(time.monotonic()-start,3),
                  'authSHA256': hashlib.sha256(source.read_bytes()).hexdigest(), 'command': command}
        results.append(result)
        artifacts = pathlib.Path('test-results')
        if artifacts.exists():
            shutil.copytree(artifacts, OUT / ('recovery-trash-' + label + '-artifacts'), dirs_exist_ok=True)
        if label == 'red':
            messages = []
            def errors(suites):
                for suite in suites:
                    errors(suite.get('suites', []))
                    for spec in suite.get('specs', []):
                        for test in spec.get('tests', []):
                            for run in test.get('results', []):
                                messages.extend(e.get('message','') for e in run.get('errors',[]))
            errors(report['suites'])
            message = re.sub(r'\x1b\[[0-9;]*m', '', '\n'.join(messages))
            assert status != 0 and stats['unexpected'] == 1 and stats['skipped'] == 0
            assert 'recovery-phrase-saved' in message and 'Expected: 0' in message and 'Received: 1' in message, message
            result['confirmedFailure'] = 'Saved appeared while the private Trash upload was still deliberately held.'
        else:
            assert status == 0 and stats['expected'] == 1 and stats['unexpected'] == stats['skipped'] == stats['flaky'] == 0
        print(json.dumps(result), flush=True)
    # Alternate unchanged-input cold recovery flows on the same bounded runner.
    # The baseline test explicitly waits for relay-held Trash before closing its
    # original browser, so it is a valid successful-flow performance comparison.
    for sample in range(3):
        for label in (['baseline', 'candidate'] if sample % 2 == 0 else ['candidate', 'baseline']):
            source.write_bytes(candidate if label == 'candidate' else subprocess.check_output(['git','show',baseline+':'+str(source)]))
            name = f'recovery-performance-{sample}-{label}'
            command = ['pnpm','exec','playwright','test','e2e/recovery-phrase.spec.ts','--project=chromium',
                       '--retries=0','--reporter=json','-g','brings the files back when every other device is gone']
            env = dict(os.environ, DRIVE_RECOVERY_METRICS=str(OUT/'recovery-performance.jsonl'), DRIVE_RECOVERY_LABEL=label)
            with (OUT/(name+'.json')).open('wb') as report, (OUT/(name+'.log')).open('wb') as log:
                status = subprocess.run(command, stdout=report, stderr=log, env=env).returncode
            report = json.loads((OUT/(name+'.json')).read_text())
            stats = report['stats']
            results.append({'label':name,'exit':status,'stats':stats,'command':command})
            assert status == 0 and stats['expected'] == 1 and stats['unexpected'] == stats['skipped'] == stats['flaky'] == 0
finally:
    source.write_bytes(candidate)
    (OUT / 'recovery-trash-regression.json').write_text(json.dumps({'baseline':baseline,'results':results,
        'candidateRestored':source.read_bytes()==candidate},indent=2)+'\n')
