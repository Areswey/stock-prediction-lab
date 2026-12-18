"""LightGBM原生训练：JSON行协议，模型按批继续学习，不运行排盘或修改数据库。"""
import json
import sys

import lightgbm as lgb
import numpy as np
from scipy.sparse import csr_matrix


PARAMETERS = {
    "objective": "binary",
    "boost_from_average": False,
    "learning_rate": 0.05,
    "num_leaves": 15,
    "max_depth": 4,
    "min_data_in_leaf": 5,
    "lambda_l2": 0.01,
    "feature_pre_filter": False,
    "use_missing": False,
    "zero_as_missing": False,
    "predict_disable_shape_check": True,
    "deterministic": True,
    "force_col_wise": True,
    "num_threads": 2,
    "seed": 0,
    "verbosity": -1,
}


def tree_for_prediction(node):
    if "leaf_value" in node:
        return {"value": node["leaf_value"]}
    left = tree_for_prediction(node["left_child"])
    right = tree_for_prediction(node["right_child"])
    count = node["internal_count"]
    left_count = node["left_child"].get("internal_count", node["left_child"].get("leaf_count", 0))
    value = (left["value"] * left_count + right["value"] * (count - left_count)) / count
    if node["decision_type"] != "<=":
        raise ValueError("不支持非数值命理特征分裂")
    return {"feature": node["split_feature"], "threshold": node["threshold"], "value": value, "left": left, "right": right}


def train_head(matrix, labels, weights, previous, preferred, constraints, *, common=False, eligible=None):
    base = lgb.Booster(model_str=previous) if previous else None
    base_parameters = {**PARAMETERS, "num_leaves": 2, "max_depth": 1} if common else PARAMETERS
    dataset = lgb.Dataset(matrix, label=labels, weight=weights, params=base_parameters, free_raw_data=False)
    model = base
    groups = [set(preferred), set(range(matrix.shape[1])) - set(preferred)]
    for allowed in groups:
        if eligible is not None:
            allowed &= eligible
        if not allowed:
            continue
        parameters = {**base_parameters, "feature_contri": [int(index in allowed) for index in range(matrix.shape[1])],
                      "monotone_constraints": constraints}
        model = lgb.train(parameters, dataset, num_boost_round=1, init_model=model, keep_training_booster=True)
    model.reset_parameter({"feature_contri": [1] * matrix.shape[1]})
    return {"modelString": model.model_to_string(), "iterations": model.current_iteration(),
            "trees": [tree_for_prediction(tree["tree_structure"]) for tree in model.dump_model()["tree_info"]]}


def train(request):
    if request["algorithm"] != "lightgbm-v2":
        raise ValueError("模型版本不一致")
    preferred = request.get("preferredIndices")
    constraints = request.get("monotoneConstraints")
    if not isinstance(constraints, list) or len(constraints) != request["featureCount"] or any(type(value) is not int or value not in (-1, 0, 1) for value in constraints):
        raise ValueError("命理贡献方向约束无效")
    if not isinstance(preferred, list) or any(type(index) is not int or not 0 <= index < request["featureCount"] for index in preferred) or len(set(preferred)) != len(preferred):
        raise ValueError("喜忌优先学习索引无效")
    rows = request["rows"]
    values, indices, indptr = [], [], [0]
    for row in rows:
        for index, value in row["x"]:
            if not np.isfinite(value) or value < 0:
                raise ValueError("命理输入无效")
            indices.append(index)
            values.append(value)
        indptr.append(len(values))
    matrix = csr_matrix((np.asarray(values, dtype=np.float64), np.asarray(indices, dtype=np.int32),
                         np.asarray(indptr, dtype=np.int32)), shape=(len(rows), request["featureCount"]))
    common = request.get("common", False)
    if type(common) is not bool:
        raise ValueError("共用训练模式无效")
    eligible = request.get("magnitudeIndices") if common else None
    if common and (not isinstance(eligible, list)
                   or any(type(i) is not int or not 0 <= i < request["featureCount"] for i in eligible)
                   or eligible != sorted(set(eligible))):
        raise ValueError("共用程度列无效")
    selected = [i for i, row in enumerate(rows) if row["magnitude"] is not None]
    magnitude_weights = [rows[i].get("magnitudeWeight") for i in selected] if common else np.ones(len(selected))
    if common and any(type(w) not in (int, float) or not np.isfinite(w) or w <= 0 for w in magnitude_weights):
        raise ValueError("共用程度权重无效")
    direction = train_head(matrix, [row["y"] for row in rows], [row["strength"] for row in rows],
                           request.get("booster"), preferred, constraints, common=common)
    magnitude = train_head(matrix[selected], [rows[i]["magnitude"] for i in selected], magnitude_weights,
                           request.get("magnitude"), preferred, [0] * request["featureCount"], common=common,
                           eligible=set(eligible) if common else None) if selected and (not common or eligible) else None
    return {"booster": direction, "magnitude": magnitude, "libraryVersion": lgb.__version__}


for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        result = train(request)
        print(json.dumps({"id": request["id"], **result}, allow_nan=False), flush=True)
    except Exception as error:
        print(json.dumps({"id": request.get("id"), "error": str(error)}), flush=True)
