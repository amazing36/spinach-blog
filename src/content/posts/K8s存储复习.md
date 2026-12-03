---
title: K8s 存储复习
published: 2026-12-01
tags:
  - Kubernetes
  - 存储
  - emptyDir
  - StorageClass
  - hostPath
category: K8s
image: ""
description: 一条「不推荐用 emptyDir」的规范检查，把 K8s 存储重新过一遍：临时卷、持久卷（PV/PVC/StorageClass/访问模式）、节点本地（hostPath/local PV）、接口层 CSI。
draft: false
---

> [!NOTE] 向系统学习
> 这篇是个人复习笔记，不是教程。想系统学习，去看 [Kubernetes 架构](https://jimmysong.io/zh/book/kubernetes-handbook/architecture)吧

一个服务启动时要先把插件包从对象存储拉下来，放到本地目录再加载。方案里我给它挂了个 `emptyDir`。

规范检查报了**不推荐使用 emptyDir**。

`emptyDir` 能跑，也能用。这条告警真正的意思不是「空目录有罪」，而是——**你把数据放在了不该放的地方**。

顺着这个点，把 K8s 存储重新过一遍。规范检查其实在问一件事：你说得清为什么放这儿吗。

## 先分诊：三个问题

存储类型看着多，落到选型上先答三问：

1. **数据要活多久？** 跟 Pod 一起死，还是要活过 Pod、活过节点
2. **谁能访问？** 一个容器、同 Pod 多容器、同节点多 Pod、跨节点多 Pod
3. **丢了会怎样？** 能重建、要能恢复、绝对不能丢


K8s 的存储大致是三类资源加一个接口：**临时卷**（跟着 Pod 死）、**持久卷**（活过 Pod）、**节点本地**（绕过抽象直接借盘），接口层是 CSI，负责把上面三类落地。

## 一、临时卷：跟着 Pod 死

生命周期绑在 Pod 上。Pod 没了，数据没了。

| 类型 | 用途 |
|---|---|
| `emptyDir` | 空目录，Pod 内的临时空间 |
| `emptyDir` + `medium: Memory` | 上面那个，但落在内存（tmpfs） |
| `configMap` | 把配置当文件挂进容器 |
| `secret` | 同上，给敏感数据 |
| `downwardAPI` | 把 Pod 自己的元信息（标签、IP、limits）写成文件 |
| `projected` | 把上面几种合成一个目录 |
| `CSI ephemeral` | 由支持该特性的 CSI 驱动提供的临时卷 |
| `generic ephemeral` | 临时，但走 PVC 的供给体系，Pod 删了卷跟着删 |

### 注意点

**生命周期跟 Pod 走，跟容器没关系。** 容器崩溃重启，目录还在、数据还在。它消失的时机是 Pod 消失：滚动更新、节点驱逐、HPA 缩容、强制重调度。

**落盘是节点磁盘。** 这是它最危险的地方，后面单独说。

**`sizeLimit` 超限的后果，两种介质不一样。** 磁盘型超限，写入先成功，kubelet 下一轮扫描才把 Pod 标记 `Evicted`；内存型超限，`write()` 直接返回 `ENOSPC`。前者连累整个 Pod，后者只是写不进去。注意这条驱逐走的是「卷超限」的判定，不需要节点先进 `DiskPressure`。

**`sizeLimit` 只约束这一个卷。** Pod 的总量还受 `resources.limits.ephemeral-storage` 管着——卷级 `sizeLimit`、容器级 limit、Pod 汇总，三层任一超限都可能被驱逐。加了 `sizeLimit` 不等于安全。

**内存型必须配 limit 一起算。** tmpfs 的页算进容器内存 cgroup，不设 `sizeLimit` 时写爆的表现是 `OOMKilled`——`kubectl describe` 只显示 `OOMKilled`，不会告诉你是 tmpfs 吃的。因为 tmpfs 在内核眼里就是匿名内存页，跟进程堆一个样。你会去查堆、查 GC，查一整天。

**`/dev/shm` 默认只有 64Mi。** 这是容器运行时的默认值，K8s 不设它。JVM、PyTorch DataLoader、无头 Chrome 都依赖共享内存，太小会崩出 `No space left on device`、DataLoader worker 被 kill、或者 Chrome 建共享内存失败。

**configMap / secret 也是卷，也有坑。** 单个对象上限 1MiB；更新到容器里有延迟（kubelet 同步周期）；用 `subPath` 挂载的文件**不会**跟着更新，改了要重启 Pod。

### 为什么「落盘」是根本问题

`emptyDir` 默认落在节点磁盘上，和容器可写层、镜像、日志共用同一块盘。

一个 Pod 往里写 20G，不是「这个 Pod 失败」这么简单：kubelet 判定节点 `DiskPressure`，按优先级和「超出 request 的幅度」驱逐该节点上的 Pod——先走 `BestEffort` 和用量超了 request 的 `Burstable`，`Guaranteed` 和没超 request 的排在最后。

所以写盘的那个不一定先死，倒是没设 `ephemeral-storage` request 的邻居容易先走。

节点磁盘被打满的后果不止驱逐：镜像拉不下来、容器起不来、kubelet 自己可能异常。

这件事的麻烦在于，**很多产品默认就这么用**。各种 chart 模板里给缓存、临时文件、上传中转挂 `emptyDir` 是常见写法，单节点看着没事，集群规模上来、镜像和日志一起堆，某天某个 Pod 把节点写满，全节点的服务一起遭殃。

官方文档在本地临时存储那一页专门讲了计量和驱逐，但模板里不会提醒你。

### 这次的答案：emptyDir + memory + sizeLimit

三问对一遍：

| 问题 | 答案 |
|---|---|
| 数据要活多久 | 到 Pod 结束就够。插件包在对象存储里有一份，重建时重新拉 |
| 谁能访问 | 每个 Pod 各要一份，不需要跨 Pod 共享 |
| 丢了会怎样 | 重新拉一次即可 |

所以 PVC 是过度设计——为了一份随时能重下的插件包，多出供给、绑定、回收这些环节，还长期占一块盘。（而且最主要的是已经定义了是deployment类型了，不好修改呀。）

但普通 emptyDir 也不能用，原因就是上面那条：它写节点磁盘，插件包大的时候，各产品都去往里边写会把节点打满。

换成内存型：

```yaml
volumes:
  - name: plugins
    emptyDir:
      medium: Memory
      sizeLimit: 512Mi   # 示意值，按实际插件包峰值定
volumeMounts:
  - name: plugins
    mountPath: /opt/plugins
```

**`sizeLimit` 必须写，而且要和容器 limit 一起算。** 应用的堆是固定的大头，插件是变量。limit 只按堆给，插件一加载就撞上限，表现是 `OOMKilled` 加一个 137，看不出是谁吃的。按「堆 + 直接内存 + 插件峰值 + 余量」重新给 limit，问题消失。

为什么不是「磁盘型 + sizeLimit」？因为两者的超限行为不同：磁盘型是异步驱逐，超了还能继续写，等 kubelet 扫描到，节点可能已经满了；内存型是内核同步 `ENOSPC`，写不进去就是写不进去。要防的是「把节点打满」，同步失败比事后驱逐更可靠。

还有一点是工程上的：**启动脚本要幂等**。默认「加载前先清目录」是安全的；默认「目录空才拉」，容器重启后用的就是上次的残留文件，换了插件版本会踩到。

规范检查这边，把理由写进方案、注明改用内存型并配了 `sizeLimit`，比单纯删掉 `emptyDir` 更合适——检查要的是解释，不是绕过。

## 二、持久卷：活过 Pod

数据要活过 Pod，进入 PV / PVC / StorageClass 这套。三问的答案：活过 Pod、可能要跨节点访问、不能丢——所以它是唯一能承载「丢了要出事」的那类数据。

- **PV（PersistentVolume）**：一块存储资源
- **PVC（PersistentVolumeClaim）**：用户提的需求（多大、什么访问模式）
- **StorageClass**：供给模板，决定「谁去建卷、建成什么样」

三者解耦是设计核心：使用者说需求，模板给规格，插件给资源。生命周期四步：**供应 → 绑定 → 使用 → 回收**。

![StorageClass、Provisioner、PV、PVC 的关系](images/K8s存储复习/Pasted-image-20261203234116.png)

图里三个箭头分别对应这三步：PVC 向 StorageClass 提请求，StorageClass 用 `provisioner` 去建卷，建出来的 PV 最后绑到 PVC 上。

### StorageClass

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: ssd
provisioner: disk.csi.example.com   # 谁来建卷
parameters:                          # 驱动自己的参数
  type: ssd
reclaimPolicy: Retain                # 删 PVC 后卷怎么办
volumeBindingMode: WaitForFirstConsumer  # 什么时候绑定
allowVolumeExpansion: true           # 允不允许扩容
```

几个字段的实际影响：

- **`provisioner`** 指向 CSI 驱动。写错了 PVC 会一直 `Pending`
- **`parameters`** 是驱动自定义的，常见的有磁盘类型、IOPS、加密开关。不同驱动支持的键完全不同，照抄别人的会失败
- **`reclaimPolicy`** 决定「PV 释放之后，底层那块盘怎么处理」，默认是 `Delete`
- **`volumeBindingMode`** 默认 `Immediate`。有拓扑约束的场景（本地盘、指定可用区）必须用 `WaitForFirstConsumer`，等 Pod 出现再绑，否则 Pod 一直 `Pending`
- **`allowVolumeExpansion`** 控制能不能扩，默认不开。开了只是许可，能不能真扩还要看驱动

**回收策略三个取值，实际后果差别很大：**

| 取值           | 删 PVC 之后                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------- |
| `Delete`（默认） | PV 对象删掉，再调插件把底层盘一起销毁。云盘、块存储基本都是这个效果，删完找不回来                                               |
| `Retain`     | PV 变成 `Released`，盘和数据都留着，但不会自动被新 PVC 绑上（`claimRef` 还指着旧的）。要复用得手工清 `claimRef` 再绑，或者把数据拷出来 |
| `Recycle`    | 早期选项，实际做法是清空卷再重新可用，已废弃，别再配                                                               |

所以「重要数据必须显式写 `Retain`」的意思是：**别让它自动删盘**。但 `Retain` 不等于备份——数据还在原来那块盘上，盘坏了照样没。

一个集群可以有多套 StorageClass：`ssd`、`hdd`、`backup`，PVC 里用 `storageClassName` 选。

### 注意点

**PVC 独立于 Pod，但不会自动回收。** 删了 Deployment 之后 PVC 还在，得自己评估要不要清。漏了就是长期占一块盘。

### 访问模式：一行 `accessModes`，写错就绑不上

PVC 里有一行 `accessModes`，声明「这个卷允许怎么被挂载」：

```yaml
accessModes: ["ReadWriteOnce"]
```

它看着只是声明，实际是两个作用：**绑定时用来匹配后端能力**（后端不支持这个模式，PVC 就一直 `Pending`），以及**限制 K8s 怎么把卷挂到节点上**。

| 模式                        | 含义         |
| ------------------------- | ---------- |
| `ReadWriteOnce` (RWO)     | 单节点读写挂载    |
| `ReadOnlyMany` (ROX)      | 多节点只读挂载    |
| `ReadWriteMany` (RWX)     | 多节点读写挂载    |
| `ReadWriteOncePod` (RWOP) | 单 Pod 读写挂载 |

**RWO 是「单节点」，不是「单 Pod」。** 同节点上多个 Pod 可以同时挂同一个 RWO 卷。要真正单 Pod 独占，用 RWOP。

但访问模式**不提供写保护**。同节点多 Pod 挂同一个 RWO 卷，就是并发读写同一份数据，K8s 不拦。RWX 也不保证 POSIX 锁和强一致。想共享写，得应用自己处理锁。

**RWX 是稀缺能力。** 块存储（云盘、大部分 CSI 块驱动）通常只给 RWO。要 RWX 得上文件存储：NFS、CephFS、部分云厂商的文件存储产品。选型时先确认后端支不支持，别写完 PVC 才发现绑不上。

### 扩容与缩容

**能扩，但要连着三层一起看：** StorageClass 的 `allowVolumeExpansion`、驱动本身支不支持、文件系统支不支持。

- 开关没开时改 PVC 会被 API 拒掉。可以给 StorageClass 打开这个开关再改（这个字段允许后补，不用重建 StorageClass），或者只能重建 PVC
- 文件系统扩容只支持 XFS / Ext3 / Ext4。能不能在线扩取决于文件系统和驱动，不行的要等下次 Pod 启动才做
- 扩容卡住时，常见救法是把 PV 临时改成 `Retain`、重建 PVC 再恢复数据

**不能缩。** 想把 500Gi 的 PVC 改成 100Gi，没有官方路径，API 就直接拒了。唯一接近的做法是新建一个小的 PVC，把数据迁过去，删掉旧的；或者从快照恢复到更小的卷（少数驱动支持）。所以申请容量时宁可按峰值给，别按当下给。

## 三、节点本地：hostPath 与 local PV

前面两类都是 K8s 在管：一类跟着 Pod 一起死，一类由 PV/PVC 声明式供给。这一层反过来——直接用节点上的盘，K8s 不参与分配，也不管它的生命周期。

什么时候需要：要读的数据本来就在宿主机上，容器里根本看不到。

### hostPath：把宿主机路径直接挂进容器

```yaml
volumes:
  - name: host-logs
    hostPath:
      path: /var/log/pods
      type: Directory
volumeMounts:
  - name: host-logs
    mountPath: /host-logs
    readOnly: true
```

日志是最典型的例子。容器的标准输出由运行时写到宿主机磁盘上，容器内看不见其他容器的日志。日志采集 agent 要采全节点的日志，就必须把宿主机目录挂进来。

开源采集器 LoongCollector 的 DaemonSet 就是这么做的，配置里有几个细节值得看：

- 把宿主机 `/` 挂到容器内 `/logtail_host`，**只读**
- 单独挂 `/var/run`，用来拿容器运行时的 socket
- 挂载上带 `mountPropagation: HostToContainer`，让宿主机上后续新建的挂载点也能被容器看到
- checkpoint 目录用 `hostPath: DirectoryOrCreate`，保存采集位点，容器重启不丢
- `tolerations: - operator: Exists`，保证带污点的节点也跑

采集规则里写的路径长这样（containerd / CRI-O 集群）：

```
/logtail_host/var/log/pods/**/*.log
```

老版本用 Docker 的节点，日志落在 `/var/lib/docker/containers/<id>/<id>-json.log`，规则要写那一份。1.24 之后 dockershim 被移除，主力是 containerd，还按 Docker 路径配就采不到东西。

容器里看不到这些文件，全靠 hostPath 那一挂。

### hostPath 的坑

**挂载范围要最小。** 上面挂 `/` 是为了通用，风险也最大——容器能读到宿主机上几乎全部文件。能用精确路径就别挂根目录。

**`mountPropagation` 不设会漏数据。** 默认 `None`，宿主机上新挂载的目录容器内看不见。日志采集靠它才不漏新 Pod 的日志目录。

**hostPath 约等于给了一半 root。** 能读写宿主机任意路径，包括 `/etc`、`/var/run/docker.sock`、`/proc`。多租户集群必须用准入策略限制。

**路径依赖容器运行时。** containerd / CRI-O 的日志在 `/var/log/pods`（kubelet 还会在 `/var/log/containers` 下建软链），Docker 的在 `/var/lib/docker/containers`。换运行时就得换路径。

**它有自己的额度之外。** 用量**不计入** Pod 的 `ephemeral-storage` request/limit，但照样占节点磁盘，照样能触发 `DiskPressure`。

**宿主机时间跳变会影响采集。** 节点时间被校正，采集器按时间戳判断位点，可能重复采或者漏采。

### local PV：hostPath 的「声明式版本」

要用本地盘做长期存储，别直接用 hostPath，用 local PV：

```yaml
apiVersion: v1
kind: PersistentVolume
metadata:
  name: local-ssd
spec:
  capacity:
    storage: 500Gi
  accessModes: ["ReadWriteOnce"]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: local-storage
  local:
    path: /mnt/ssd
  nodeAffinity:
    required:
      nodeSelectorTerms:
        - matchExpressions:
            - key: kubernetes.io/hostname
              operator: In
              values: ["node-1"]
```

它和 hostPath 的差别不在底层（都是节点磁盘），在**管理方式**：走 PV/PVC、有容量和回收策略、`nodeAffinity` 让调度器知道盘在哪、能被多个 Pod 按 PVC 消费、数据可以按 `Retain` 留着。

两个必须注意的前提：

- **回收策略只能用 `Retain`。** local 卷没有实现删除逻辑，写成 `Delete` 会卡在 `Released` 并报 `VolumeFailedDelete`，数据也不会被清——等于既没删干净也没释放
- **要配一个 `volumeBindingMode: WaitForFirstConsumer` 的 StorageClass。** 只给 PV 不给它，默认 `Immediate` 绑定会在不知道 Pod 调度约束的情况下绑定，Pod 起不来

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: local-storage
provisioner: kubernetes.io/no-provisioner   # 静态 PV，不需要动态供给
volumeBindingMode: WaitForFirstConsumer
```

代价是数据绑节点。节点挂了，盘上的数据要人工救。

这一层的三问答案：数据本来就在节点上、只能单节点访问、丢了得人工救。所以它适合做本地加速和采集，不适合放"丢了要出事"的数据。

### 三者对比

|          | emptyDir | hostPath        | local PV       |
| -------- | -------- | --------------- | -------------- |
| 数据在哪     | 节点磁盘或内存  | 节点指定路径          | 节点指定路径         |
| 谁管       | K8s      | 你自己             | K8s（声明式）       |
| 调度感知     | 不涉及      | 无               | 有 nodeAffinity |
| 多 Pod 消费 | 同 Pod 内  | 手写同路径           | 走 PVC          |
| 换节点      | 丢        | 丢               | 丢（但会被拦在调度前）    |
| 典型用途     | 临时空间、缓存  | 日志采集、运行时 socket | 本地高性能存储        |

## 四、接口层：CSI

K8s 核心不实现任何存储，只定义接口。CSI（容器存储接口）就是这个标准。

好处是解耦：存储厂商写一次驱动，多个编排平台能用；K8s 加新存储不用改核心。

CSI 覆盖的能力：供应/删除、挂载/卸载、快照、扩容、用量指标。健康监控在 K8s 侧还是 alpha，要开 feature gate 加驱动支持才有用。


## 参考

- [Kubernetes 存储系统概览 · Jimmy Song](https://jimmysong.io/zh/book/kubernetes-handbook/storage/overview/)
- [Kubernetes 官方文档 · Storage](https://kubernetes.io/docs/concepts/storage/)
- [Kubernetes 官方文档 · 本地临时存储](https://kubernetes.io/docs/concepts/storage/ephemeral-storage/)
- [LoongCollector · Kubernetes 使用](https://github.com/alibaba/loongcollector/blob/main/docs/cn/installation/start-with-k8s.md)