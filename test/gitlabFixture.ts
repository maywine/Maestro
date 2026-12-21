import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const repoPath = 'team/nested/repo';
export const mrUrl = 'https://gitlab.example.com/' + repoPath + '/-/merge_requests/42';
export const endpoint = 'projects/team%2Fnested%2Frepo/merge_requests/42';
export const defaultHead = 'a'.repeat(40);
export const defaultBase = 'b'.repeat(40);

export function glabFixture(bin: string) {
  writeFileSync(join(bin, 'glab'), `#!/usr/bin/env python3
import json
import sys
from pathlib import Path

if (Path.home() / 'release-fixture.py').is_file():
    import runpy
    runpy.run_path(str(Path.home() / 'release-fixture.py'))
    sys.exit(0)
if sys.argv[1:6] != ['api', '--hostname', 'gitlab.example.com', '--method', 'GET']:
    sys.exit('unexpected glab operation')
endpoint = sys.argv[-1]
state = Path('.git/fixture.json')
responses = json.loads(state.read_text())
with Path('.git/requests').open('a') as trace:
    print(endpoint, file=trace)
if endpoint not in responses:
    sys.exit('unknown request')
data = responses[endpoint]
if isinstance(data, str):
    sys.exit(data)
if isinstance(data, list) and sys.argv[6] != '--paginate':
    sys.exit('pagination required')
if isinstance(data, dict) and 'versions' in data:
    current = data['versions'].pop(0)
    state.write_text(json.dumps(responses))
    data = current
if isinstance(data, list) and len(data) > 1:
    print(json.dumps(data[:1]) + json.dumps(data[1:]))
else:
    print(json.dumps(data))
`,{mode:0o700});
}

export function mrData(head = defaultHead) {
  return {iid:42, title:'修复缺陷', state:'opened', sha:head, web_url:mrUrl, source_project_id:9, source_branch:'feature/one',
    target_branch:'main', changes_count:'1', diff_refs:{base_sha:defaultBase,head_sha:head},
    head_pipeline:{id:17,sha:head,status:'running',web_url:'https://gitlab.example.com/jobs/17'}};
}

export function saveResponses(cwd: string, data: Record<string,unknown>) {
  writeFileSync(join(cwd,'.git','fixture.json'),JSON.stringify(data));
}
