import CoreGraphics

struct ChromeRegions: Equatable {
    struct Box: Equatable, Decodable {
        var x, y, width, height: Double

        func contains(_ point: CGPoint) -> Bool {
            CGRect(x: x, y: y, width: width, height: height).contains(point)
        }
    }

    enum Press {
        case content
        case drag
        case activation
    }

    var isLoaded = false
    var dragRegions: [Box] = []
    var interactiveRegions: [Box] = []
    var guardedRegions: [Box] = []

    func press(at point: CGPoint, isKeyWindow: Bool) -> Press {
        let within = { (boxes: [Box]) in boxes.contains { $0.contains(point) } }
        if !isKeyWindow, !isLoaded || within(guardedRegions) {
            return .activation
        }
        return within(dragRegions) && !within(interactiveRegions) ? .drag : .content
    }
}

extension ChromeRegions: Decodable {
    private enum Keys: CodingKey {
        case dragRegions, interactiveRegions, guardedRegions
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        isLoaded = true
        dragRegions = try container.decode([Box].self, forKey: .dragRegions)
        interactiveRegions = try container.decode([Box].self, forKey: .interactiveRegions)
        guardedRegions = try container.decode([Box].self, forKey: .guardedRegions)
    }
}
