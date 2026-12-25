"use strict";

const { Router } = require("express");
const { requireAuth, requireAdmin } = require("../middleware/auth.middleware");
const graphController = require("../controllers/graph.controller");

const router = Router();

// 图谱阅读需登录；写操作（重建/草稿审批）仅管理员
router.use(requireAuth);

router.get("/overview", graphController.listOverview);
router.post("/anchor", graphController.anchorQuery);
router.get("/nodes/:nodeId/explore", graphController.exploreNode);

// 管理员：重建图谱与语义草稿审批
router.post("/rebuild", requireAdmin, graphController.rebuild);
router.get("/drafts", requireAdmin, graphController.listDrafts);
router.post("/drafts/:draftId/resolve", requireAdmin, graphController.resolveDraft);

module.exports = router;
