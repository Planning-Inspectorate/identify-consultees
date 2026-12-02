import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import request from 'supertest';
import { createManageTestApp, createManageTestService } from '../testing/create-test-app.ts';

describe('admin section', () => {
	const service = createManageTestService(true);
	const app = createManageTestApp(service);

	after(async () => {
		await service.db.$disconnect().catch(() => undefined);
	});

	test('GET /admin lists the admin pages, with the menu marked', async () => {
		const response = await request(app).get('/admin');
		assert.equal(response.status, 200);
		assert.match(response.text, /<h1 class="govuk-heading-l">Admin<\/h1>/);
		assert.match(response.text, /href="\/admin" aria-current="page">Overview<\/a>/);
		for (const page of ['/admin/upload-to-blob', '/admin/import-reference-data']) {
			assert.match(response.text, new RegExp(`<h2[^>]*><a class="govuk-link" href="${page}">`));
		}
	});

	test("the header has only Home and Sign out - the admin section isn't linked from it", async () => {
		for (const page of ['/', '/admin']) {
			const response = await request(app).get(page);
			const links = [...response.text.matchAll(/class="govuk-service-navigation__link" href="([^"]+)"/g)];
			assert.deepEqual(
				links.map((link) => link[1]),
				['/', '/auth/signout'],
				page
			);
		}
	});

	test('the removed Database pages, and their row pages, are not found', async () => {
		for (const page of [
			'/admin/database',
			'/admin/database/consultee-areas?q=a',
			'/admin/database/consultee-areas/44444444-0000-0000-0000-00000000ad01',
			'/admin/database/case-boundaries?q=EN01',
			'/admin/database/case-boundaries/44444444-0000-0000-0000-00000000ad02'
		]) {
			assert.equal((await request(app).get(page)).status, 404, page);
		}
	});

	test('GET /admin/upload-to-blob renders the upload form in the admin layout', async () => {
		const response = await request(app).get('/admin/upload-to-blob');
		assert.equal(response.status, 200);
		assert.match(response.text, /<h1 class="govuk-heading-l">Reference data files<\/h1>/);
		assert.match(response.text, /aria-current="page">Reference data files<\/a>/);
		// copying is the Promote reference data pipeline's, not a button here
		assert.doesNotMatch(response.text, /Copy the files/);
	});

	test('where the reference data cannot be changed, the pages only report it', async () => {
		const reportOnly = createManageTestApp(createManageTestService(true, { referenceDataChanges: false }));
		const agent = request.agent(reportOnly);
		const page = await agent.get('/admin/import-reference-data');
		assert.equal(page.status, 200);
		assert.match(page.text, /<h1 class="govuk-heading-l">Reference data<\/h1>/);
		assert.doesNotMatch(page.text, /Reference data files/);
		assert.equal((await agent.get('/admin/upload-to-blob')).status, 404);
		// no route to load or clear, even with a CSRF token
		const token = /name="_csrf" value="([^"]+)"/.exec((await agent.get('/')).text)?.[1];
		for (const path of [
			'/import-reference-data/run-consultee-area-group',
			'/import-reference-data/clear-consultee-areas'
		]) {
			const response = await agent.post(`/admin${path}`).type('form').send({ _csrf: token, group: 'energy' });
			assert.equal(response.status, 404, path);
		}
	});

	test("POST /admin/upload-to-blob/blocks and /commit take a file's parts with the page's CSRF token", async () => {
		// the routes the page's script (blob-upload.js) sends a file through, a part at a time: the
		// raw parser reads the part, and the token travels in a header since the body is the file's
		const agent = request.agent(app);
		const page = await agent.get('/admin/upload-to-blob');
		const token = /data-csrf-token="([^"]+)"/.exec(page.text)?.[1];
		assert.ok(token);
		const sendPart = (headers: Record<string, string>) =>
			agent
				.post('/admin/upload-to-blob/blocks?name=test.geojson&block=0')
				.set({ 'content-type': 'application/octet-stream', ...headers })
				.send(Buffer.from('{"type":"FeatureCollection"}'));

		// without the token, lusca refuses it - the app's error handler answers its error page
		assert.ok((await sendPart({})).status >= 400);
		// past the CSRF check and the parser, to the test service's missing blob storage
		const part = await sendPart({ 'x-csrf-token': token });
		assert.equal(part.status, 503);
		assert.match(part.body.error, /not configured/);
		const commit = await agent
			.post('/admin/upload-to-blob/commit')
			.set('x-csrf-token', token)
			.send({ name: 'test.geojson', blocks: 1 });
		assert.equal(commit.status, 503);
		assert.match(page.text, /src="\/javascripts\/blob-upload-[0-9a-f]{8}\.js"/);
	});

	test('POST /admin/upload-to-blob/run accepts a multipart file and reports blob storage is not configured', async () => {
		// proves multer (applied in upload-to-blob/index.ts) actually parses a real multipart body
		// end-to-end - ADMIN_MULTIPART_ROUTES lets it past the CSRF check first. The test service has
		// no blobStore configured (see buildManageTestConfig), so this also exercises that guard
		// rather than a real Azure call - the successful-upload path is covered by controller.test.ts
		const response = await request(app)
			.post('/admin/upload-to-blob/run')
			.attach('file', Buffer.from('{}'), 'test.geojson');
		assert.equal(response.status, 200);
		assert.match(response.text, /not configured/);
	});
});
