"use strict";

const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth.middleware');
const { successResponse } = require('../utils/response');
const { buildEffectiveConfigSnapshot } = require('../services/observability/config-snapshot.service');

/**
 * 有效配置只读快照（管理员）：用于核对线上开关与默认值，返回内容不含密钥。
 * 不提供写入能力——配置变更仍走环境变量与重启流程。
 */
function effectiveConfigHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  return successResponse(res, buildEffectiveConfigSnapshot(), '获取成功');
}

const router = express.Router();
router.get('/effective', requireAuth, requireAdmin, effectiveConfigHandler);

module.exports = { router, effectiveConfigHandler };
