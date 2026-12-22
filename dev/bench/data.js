window.BENCHMARK_DATA = {
  "lastUpdate": 1797931314987,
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
      }
    ]
  }
}