import { Page } from '@playwright/test';

/**
 * Component Object Model for the Generation Panel.
 * Wraps: GenerationPanel.tsx (RadianceGenerationPanel)
 */
export class GenerationPanelComponent {
    readonly page: Page;

    constructor(page: Page) {
        this.page = page;
    }

    get panel() {
        return this.page.getByTestId('radiance-generation-panel');
    }

    /** Model picker — the Radiance panel has no workflow menu. */
    get modelSelect() {
        return this.panel.getByLabel('Model');
    }

    get operationSelect() {
        return this.panel.getByLabel('Operation');
    }

    get prompt() {
        return this.panel.getByLabel('Prompt');
    }

    get generateButton() {
        return this.panel.getByRole('button', { name: 'Generate', exact: true });
    }

    get progressBar() {
        return this.panel.locator('.MuiLinearProgress-root').first();
    }

    /** The job-row cancel control, labelled `Cancel <generation id>`. */
    get cancelCurrentButton() {
        return this.panel.getByRole('button', { name: /^Cancel / }).first();
    }

    async clickGenerate() {
        await this.generateButton.click();
    }

    async clickCancel() {
        await this.cancelCurrentButton.click();
    }

    async selectModel(name: string) {
        await this.modelSelect.click();
        await this.page.getByRole('option', { name, exact: true }).click();
    }

    async selectOperation(name: string) {
        await this.operationSelect.click();
        await this.page.getByRole('option', { name, exact: true }).click();
    }
}