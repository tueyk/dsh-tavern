window.BENCHMARK_DATA = {
  "lastUpdate": 1798424096533,
  "repoUrl": "https://github.com/tueyk/dsh-tavern",
  "entries": {
    "Mobile Web Benchmark (4x CPU)": [
      {
        "commit": {
          "author": {
            "email": "joueyk@163.com",
            "name": "tueyk",
            "username": "tueyk"
          },
          "committer": {
            "email": "joueyk@163.com",
            "name": "tueyk",
            "username": "tueyk"
          },
          "distinct": true,
          "id": "1dda66841396506069b7f663079ebe8d8996e156",
          "message": "chore(sync): 合并 test 分支到 main（PC 改为手动发版）\n\n同步 opencode 会话头、客户端产物、test 通道首个 APK 发布信息与 PC 手动发版工作流；合入后 main 与 test 的 runtime manifest 发布都只由 workflow_dispatch 手动触发。",
          "timestamp": "2026-12-22T17:15:47+08:00",
          "tree_id": "f6a4764826fa7dbc1d891f0d5a31ec384b29dbfb",
          "url": "https://github.com/tueyk/dsh-tavern/commit/1dda66841396506069b7f663079ebe8d8996e156"
        },
        "date": 1797931314346,
        "tool": "customSmallerIsBetter",
        "benches": [
          {
            "name": "Mobile Web FCP (4x CPU)",
            "value": 352,
            "unit": "ms",
            "extra": "min=340, max=360, runs=3"
          },
          {
            "name": "Submit to Settled Reply TBT",
            "value": 1707,
            "unit": "ms",
            "extra": "min=1663, max=1888, runs=3"
          },
          {
            "name": "Submit to Settled Reply Max Long Task",
            "value": 360,
            "unit": "ms",
            "extra": "min=347, max=439, runs=3"
          },
          {
            "name": "Mobile Scroll Frame Time P95",
            "value": 16.8,
            "unit": "ms",
            "extra": "min=16.8, max=16.8, runs=3"
          },
          {
            "name": "JS Heap Used Peak",
            "value": 56.51,
            "unit": "MB",
            "extra": "min=56.32, max=57.28, runs=3"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "joueyk@163.com",
            "name": "tueyk",
            "username": "tueyk"
          },
          "committer": {
            "email": "joueyk@163.com",
            "name": "tueyk",
            "username": "tueyk"
          },
          "distinct": true,
          "id": "d85874eb7b8a5285198cc4a2a9d7c8d6b194a334",
          "message": "chore(sync): 合并 test 分支到 main\n\n合入 test 的云端存档恢复修复、云端任务展示修复、固定分支更新判断与开场白恢复补写；重建客户端产物。",
          "timestamp": "2026-12-24T09:11:24+08:00",
          "tree_id": "f304cf251a05dc2cf19559f1e735e96fe12c0cfc",
          "url": "https://github.com/tueyk/dsh-tavern/commit/d85874eb7b8a5285198cc4a2a9d7c8d6b194a334"
        },
        "date": 1798078689946,
        "tool": "customSmallerIsBetter",
        "benches": [
          {
            "name": "Mobile Web FCP (4x CPU)",
            "value": 428,
            "unit": "ms",
            "extra": "min=428, max=428, runs=3"
          },
          {
            "name": "Submit to Settled Reply TBT",
            "value": 2234,
            "unit": "ms",
            "extra": "min=2198, max=2536, runs=3"
          },
          {
            "name": "Submit to Settled Reply Max Long Task",
            "value": 423,
            "unit": "ms",
            "extra": "min=412, max=538, runs=3"
          },
          {
            "name": "Mobile Scroll Frame Time P95",
            "value": 16.8,
            "unit": "ms",
            "extra": "min=16.8, max=133.3, runs=3"
          },
          {
            "name": "JS Heap Used Peak",
            "value": 70.62,
            "unit": "MB",
            "extra": "min=64.15, max=72.99, runs=3"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "joueyk@163.com",
            "name": "tueyk",
            "username": "tueyk"
          },
          "committer": {
            "email": "joueyk@163.com",
            "name": "tueyk",
            "username": "tueyk"
          },
          "distinct": false,
          "id": "02693bf75f1d26c73065ca28b416b887e6b25cd8",
          "message": "chore(sync): 合并上游最新代码到 main",
          "timestamp": "2026-12-28T10:04:55+08:00",
          "tree_id": "a66b726fe510a77e9d11d528d02082a0a3c5e93a",
          "url": "https://github.com/tueyk/dsh-tavern/commit/02693bf75f1d26c73065ca28b416b887e6b25cd8"
        },
        "date": 1798424094936,
        "tool": "customSmallerIsBetter",
        "benches": [
          {
            "name": "Mobile Web FCP (4x CPU)",
            "value": 468,
            "unit": "ms",
            "extra": "min=452, max=512, runs=3"
          },
          {
            "name": "Submit to Settled Reply TBT",
            "value": 2882,
            "unit": "ms",
            "extra": "min=2544, max=3140, runs=3"
          },
          {
            "name": "Submit to Settled Reply Max Long Task",
            "value": 382,
            "unit": "ms",
            "extra": "min=316, max=476, runs=3"
          },
          {
            "name": "Mobile Scroll Frame Time P95",
            "value": 16.8,
            "unit": "ms",
            "extra": "min=16.8, max=133.4, runs=3"
          },
          {
            "name": "JS Heap Used Peak",
            "value": 65.04,
            "unit": "MB",
            "extra": "min=64.32, max=67.16, runs=3"
          }
        ]
      }
    ]
  }
}