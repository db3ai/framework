import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

/** Console tests import viewer components, so `.vue` files compile here as they do in a host app. */
export default defineConfig({ plugins: [vue()] });
