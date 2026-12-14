import test from 'node:test';
import assert from 'node:assert/strict';
import { projectImageSource } from '../src/lib/procorePlannerPhotos.ts';
import { recommendProjectPost } from '../src/lib/plannerPhotoRecommendation.ts';
import { parsePost } from '../src/lib/facebookPosts.ts';
import { apiPagePermissions } from '../src/lib/independentPagePermissions.js';
import subjects from '../src/lib/plannerPhotoSubjects.json' with { type: 'json' };
const row = { id: 123, private: false, image_category_private: false, created_at: '2026-09-08T12:00:00Z', url: 'https://example.test/photo' };
test('photo copies preserve project and revision identity, capture date and visibility', () => {
  const photo = (overrides = {}, project = '456') => projectImageSource({ ...row, ...overrides }, '789', project);
  assert.notEqual(photo().id, photo({}, '567').id);
  assert.notEqual(photo().id, photo({updated_at:'2026-09-09'}).id);
  assert.equal(photo().photoDate, '2026-09-08');
  assert.equal(photo({taken_at:'2026-09-01T12:00:00Z'}).photoDate, '2026-09-01');
  for (const v of [{private:true}, {private:undefined}, {image_category_private:true}, {permanently_deleted:true}, {project_id:'567'}]) assert.equal(photo(v), null);
});
test('strong visual matches determine the subject, and distinct photos keep their input identity', () => {
  function score(id, subject, strength, vector) {
    return { id, scores:subjects.map(s=>s.id === subject ? strength : .20), embedding:vector };
  }
  const rows=[score('a','floor',.49,[1,0]),score('b','floor',.46,[1,0]),score('c','floor',.44,[0,1]),score('d','exterior',.40,[.6,.8])];
  const result=recommendProjectPost('Example', rows);
  assert.deepEqual(result.photoIds,['a','c']);
  assert.match(result.caption,/concrete floor/);
  assert.match(result.caption,/Example/);
  assert.equal(recommendProjectPost('Example',[score('x','documents',.50,[1,0])]),null);
  assert.equal(recommendProjectPost('Example',[score('x','crew',.21,[1,0])]),null);
});
test('project discovery and import use the planner permission and validate external IDs', () => {
  for(const path of ['projects','project-photos']) assert.deepEqual(apiPagePermissions('/api/facebook-posts/'+path,'POST'),['page:/facebook-posts']);
  const post={id:crypto.randomUUID(),revision:0,day:'2027-01-04',topic:'Test',angle:'Job update',notes:'',caption:'',status:'Draft',photoIds:[]};
  assert.ok(parsePost(post));
  assert.equal(parsePost({...post,projectId:'local-project'}),null);
  assert.equal(parsePost({...post,projectId:'123'}).projectId,'123');
});
