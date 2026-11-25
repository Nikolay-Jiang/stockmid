-- ============================================================
-- stockmid 参考数据表：复权因子 / 股本 / 板块
-- 2026-11 新增；只新增表，不修改既有 7 张表，可重复执行。
-- 用法：python3 apply_sql.py schema_refdata.sql
-- ============================================================

USE `TechReadyDB`;

-- 1) 复权事件：后复权，乘法累计
--    Factor 为该日起生效的累计后复权因子；
--    adjPrice(t) = rawPrice(t) * Factor(t)
CREATE TABLE IF NOT EXISTS `t_StockAdjust` (
  `StockCode`    CHAR(8) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  `ExDate`       DATE NOT NULL COMMENT '除权除息日',
  `CashDividend` DECIMAL(12,6) NOT NULL DEFAULT 0.000000 COMMENT '每股税前派息(元)',
  `ShareRatio`   DECIMAL(12,6) NOT NULL DEFAULT 0.000000 COMMENT '每股送转比例(0.8=10转8)',
  `Factor`       DECIMAL(18,8) NOT NULL COMMENT '该日起生效的累计后复权因子',
  `Source`       VARCHAR(16) NOT NULL DEFAULT 'eastmoney',
  `UpdateAt`     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`StockCode`,`ExDate`),
  KEY `idx_exdate` (`ExDate`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 2) 股本变动：市值、换手率的基础
CREATE TABLE IF NOT EXISTS `t_StockShareCapital` (
  `StockCode`     CHAR(8) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  `EffectiveDate` DATE NOT NULL COMMENT '股份变动上市日',
  `TotalShares`   BIGINT UNSIGNED NULL COMMENT '总股本(股)',
  `FloatShares`   BIGINT UNSIGNED NULL COMMENT '流通A股(股)',
  `LimitedShares` BIGINT UNSIGNED NULL COMMENT '限售股份(股)',
  `ChangeReason`  VARCHAR(64) NULL,
  `Source`        VARCHAR(16) NOT NULL DEFAULT 'eastmoney',
  `UpdateAt`      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`StockCode`,`EffectiveDate`),
  KEY `idx_effective` (`EffectiveDate`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- 3) 板块 / 指数成分
--    SectorType: industry(行业) | concept(概念) | index(指数成分) | region(地域)
--    当前快照数据 InDate 固定为 2000-01-01，OutDate 为 NULL，AsOf 记录抓取日；
--    未来接入历史成分时可直接填真实 InDate / OutDate。
CREATE TABLE IF NOT EXISTS `t_StockSector` (
  `StockCode`   CHAR(8) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  `SectorType`  VARCHAR(12) NOT NULL COMMENT 'industry|concept|index|region',
  `SectorCode`  VARCHAR(32) NOT NULL COMMENT 'BK0475 / 000300 / 行业名',
  `SectorName`  VARCHAR(64) NOT NULL,
  `SectorLevel` TINYINT NULL COMMENT '行业 1/2/3 级',
  `InDate`      DATE NOT NULL DEFAULT '2000-01-01',
  `OutDate`     DATE NULL,
  `AsOf`        DATE NOT NULL,
  `Source`      VARCHAR(16) NOT NULL DEFAULT 'eastmoney',
  PRIMARY KEY (`StockCode`,`SectorType`,`SectorCode`,`InDate`),
  KEY `idx_sector` (`SectorType`,`SectorCode`,`AsOf`),
  KEY `idx_stock_type` (`StockCode`,`SectorType`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
