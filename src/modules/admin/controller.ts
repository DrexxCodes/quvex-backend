import { adminService } from './service.js';

export const adminController = { summary: async () => adminService.summary() };
