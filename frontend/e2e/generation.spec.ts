import { test, expect } from './fixtures';
import { installApiMock } from './mocks/apiMock';
import { installWebSocketMock } from './mocks/websocketMock';

test.describe('Generation Panel', () => {

    test('@smoke Radiance panel offers models and operations, no workflow menu', async ({ page }) => {
        await installWebSocketMock(page);
        await installApiMock(page);

        const { EditorComponent } = await import('./components');
        const editor = new EditorComponent(page);
        await editor.setup();

        const { generationPanel } = editor;
        await expect(generationPanel.panel).toBeVisible();

        // Models come from /radiance/models; the first is selected by default.
        await expect(generationPanel.modelSelect).toBeVisible();
        await expect(generationPanel.modelSelect).toHaveText('Model A');

        // The operation picker is driven by the capability manifest.
        await expect(generationPanel.operationSelect).toBeVisible();
        await expect(generationPanel.operationSelect).toHaveText('Image generation');

        // There is no workflow menu or workflow select any more.
        await expect(page.getByLabel('Generation workflows')).toHaveCount(0);
        await expect(generationPanel.panel.getByLabel('Workflow')).toHaveCount(0);
    });

    test('Generation is unavailable when the Radiance server is unreachable', async ({ page }) => {
        await installWebSocketMock(page);
        await installApiMock(page, { radianceAvailable: false });

        const { EditorComponent } = await import('./components');
        const editor = new EditorComponent(page);
        await editor.setup();

        const { generationPanel } = editor;
        await expect(generationPanel.panel).toBeVisible();
        await expect(generationPanel.panel.getByText('Cannot reach the Radiance server')).toBeVisible();
        await expect(generationPanel.generateButton).toBeDisabled();
    });

    test('Generate happy path with progress', async ({ page }) => {
        await installWebSocketMock(page);
        await installApiMock(page);

        const { EditorComponent } = await import('./components');
        const editor = new EditorComponent(page);
        await editor.setup();

        const { generationPanel } = editor;

        await expect(generationPanel.generateButton).toBeEnabled({ timeout: 10000 });
        await generationPanel.prompt.fill('a comic book hero');

        await generationPanel.clickGenerate();

        // A running job exposes its progress and a dedicated cancel control.
        await expect(generationPanel.progressBar).toBeVisible();
        await expect(generationPanel.cancelCurrentButton).toBeVisible();
        await expect(generationPanel.panel.getByText(/— running/)).toBeVisible();
    });

    test('Cancel generation', async ({ page }) => {
        await installWebSocketMock(page);
        await installApiMock(page);

        const { EditorComponent } = await import('./components');
        const editor = new EditorComponent(page);
        await editor.setup();

        const { generationPanel } = editor;

        await expect(generationPanel.generateButton).toBeEnabled({ timeout: 10000 });
        await generationPanel.clickGenerate();
        await expect(generationPanel.cancelCurrentButton).toBeVisible();

        await generationPanel.clickCancel();

        await expect(generationPanel.cancelCurrentButton).toHaveCount(0);
        await expect(generationPanel.generateButton).toBeEnabled();
        await expect(generationPanel.generateButton).toHaveText('Generate');
    });

    test('A prompt survives switching models', async ({ page }) => {
        await installWebSocketMock(page);
        await installApiMock(page);

        const { EditorComponent } = await import('./components');
        const editor = new EditorComponent(page);
        await editor.setup();

        const { generationPanel } = editor;

        await expect(generationPanel.prompt).toBeVisible({ timeout: 10000 });
        await generationPanel.prompt.fill('a comic book hero');

        await generationPanel.selectModel('Model B');
        await expect(generationPanel.modelSelect).toHaveText('Model B');

        // The prompt field is rebuilt when the new model's manifest loads,
        // but the draft itself is kept.
        await expect(generationPanel.prompt).toBeVisible({ timeout: 10000 });
        await expect(generationPanel.prompt).toHaveValue('a comic book hero');
    });
});