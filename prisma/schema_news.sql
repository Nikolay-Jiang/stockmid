-- ============================================================
-- stockmid 新闻舆情表（TrendRadar 归档）
-- 2026-12 新增；只新增表，可重复执行。
-- 用法：python3 apply_sql.py /path/to/stockmid/prisma/schema_news.sql
-- ============================================================

USE `TechReadyDB`;

-- 单条热榜新闻（按日 + 快照去重）
CREATE TABLE IF NOT EXISTS `t_NewsItem` (
  `TradeDate`  DATE NOT NULL COMMENT '归属交易日',
  `Snapshot`   VARCHAR(8) NOT NULL COMMENT 'am|pm',
  `Category`   VARCHAR(64) NOT NULL DEFAULT '' COMMENT '页面分类',
  `Platform`   VARCHAR(32) NOT NULL COMMENT '来源平台',
  `TitleHash`  CHAR(32) NOT NULL COMMENT 'md5(标题归一化)',
  `Title`      VARCHAR(500) NOT NULL,
  `Url`        VARCHAR(500) NULL,
  `RankNo`     SMALLINT NULL COMMENT '分类内序号',
  `CountNo`    SMALLINT NULL COMMENT '出现次数',
  `TimeWindow` VARCHAR(32) NULL COMMENT '如 08:32~13:31',
  `IsNew`      TINYINT(1) NOT NULL DEFAULT 0,
  `UpdateAt`   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`TradeDate`,`Snapshot`,`Platform`,`TitleHash`),
  KEY `idx_news_date` (`TradeDate`,`Snapshot`),
  KEY `idx_news_category` (`TradeDate`,`Category`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 每日 / 每快照聚合指标
CREATE TABLE IF NOT EXISTS `t_NewsDaily` (
  `TradeDate` DATE NOT NULL,
  `Snapshot`  VARCHAR(8) NOT NULL COMMENT 'am|pm',
  `Metric`    VARCHAR(32) NOT NULL,
  `Value`     DECIMAL(18,6) NOT NULL,
  PRIMARY KEY (`TradeDate`,`Snapshot`,`Metric`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
