const regionNames: Record<string, string> = {
  'cn-hangzhou': '杭州', 'cn-beijing': '北京', 'cn-shanghai': '上海', 'cn-shenzhen': '深圳',
  'cn-qingdao': '青岛', 'cn-zhangjiakou': '张家口', 'cn-chengdu': '成都', 'cn-guangzhou': '广州',
  'cn-huhehaote': '呼和浩特', 'cn-wulanchabu': '乌兰察布', 'cn-hongkong': '香港',
  'ap-beijing': '北京', 'ap-shanghai': '上海', 'ap-guangzhou': '广州', 'ap-chengdu': '成都',
  'ap-chongqing': '重庆', 'ap-nanjing': '南京', 'ap-hongkong': '香港', 'ap-singapore': '新加坡',
};

export function cloudRegionLabel(regionId?: string | null) {
  return regionId ? regionNames[regionId] ?? regionId : '—';
}
